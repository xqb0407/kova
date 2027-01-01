/**
 * pi-agent sidecar 协议层：stdin NDJSON 命令分发中枢。
 * 由 旧桌面壳(Rust) 以子进程方式拉起，本层职责只有装配：
 * 解析 stdin 行 → initGate 就绪闸门 → mgmtQueue 串行（prompt 例外）→ 注册表路由。
 *
 * ===== 线协议 =====
 *
 * 通用约定：每条请求带 id；管理命令应答帧回填同 id；prompt 走流式（见下）。
 * 业务错误以 { id, type: "error", errorText, error? } 应答（handler 抛错由
 * handleLine 收口）。error 是加性的结构化归因 { code, source, retryable,
 * statusCode? }（设计文档 §8）：出口路径（未知命令/管理 catch/prompt 准备
 * catch）经分类器换算，含糊串按本地运行时归因；errorText 永久保留兜底。
 *
 *   { "type": "prompt", "id", "threadId", "text", "sessionId"?, "cwd"?, "steer"? }
 *       cwd = workspace 目录；仅在需要新建会话时使用，缺省为用户主目录
 *       steer?: true——并入当前轮：该线程忙时消息注入活跃轮（agent.steer，下次模型
 *       调用前被消费，随活跃轮转录落盘），本请求走退化流 data-steered →
 *       start 后挂起，finish 随宿主轮收尾补发（提前结束会把框架共享 status 置回
 *       ready，宿主轮会被 UI 显示为已停止；见 steerIntoActiveRun）；不占队列上限，
 *       不中止当前回复。线程空闲 / 活跃轮正在收尾 / steer 抛错时落回普通排队
 *       prompt 结束后若有后台子代理（Task 委派）仍在运行，等待其完成并在同一条
 *       reqId 消息流内注入恢复 prompt 投递报告（多 step 收敛），再发 finish
 *   { "type": "abort", "threadId"? }   中止线程（缺省全局）的父代理与后台子代理，
 *       并取消该范围内全部排队 prompt；threadId 提供时只影响该线程
 *   { "type": "shutdown" }   宿主应用退出（kill_on_exit）发起的优雅终止：全局 abort
 *       让在飞 run 把 partial 结算落盘、取消排队、停自动化调度，等全部 run idle
 *       （5s 封顶）后经 maybeExit 冲刷 stdout 退出进程；无应答帧
 *   { "type": "queue_cancel", "id", "requestId" }           → { id, type: "queue_cancelled", requestId }
 *       删除单个排队项，其 prompt 流立即 abort + finish 收尾（不执行）
 *   { "type": "queue_promote", "id", "requestId" }          → { id, type: "queue_promoted", requestId }
 *       立即发送：该项提到所属线程队首并中止该线程当前活跃 turn（其余排队项保留）
 *   { "type": "queue_steer", "id", "requestId" }            → { id, type: "queue_steered", requestId }
 *       并入当前轮：排队项注入所属线程活跃轮（不中止不排队），其流走 steered
 *       退化收尾（finish 随宿主轮收尾补发）；无活跃轮/正在收尾则报错、项原位保留
 *   { "type": "queue_clear", "id", "threadId"? }            → { id, type: "queue_cleared", threadId, cleared }
 *       整队清空（PiClient.clearQueue 契约）：取消该线程全部排队项（各自流
 *       abort+finish 收尾），cleared 为被清文本列表（供 UI 回填 composer）
 *   { "type": "queue_pop", "id", "threadId"?, "sessionId"? } → { id, type: "queue_popped", threadId, popped }
 *       弹出队首交由前端重发（前端接力泵用；仅线程空闲、无串行链节且未暂停时
 *       弹出，否则 popped 为 null——链节仍在/队列暂停，泵转而在跑轮探测重挂）
 *   { "type": "queue_pause", "id", "threadId"? }            → { id, type: "queue_paused", threadId }
 *       暂停队列（v3.1）：冻结自动派发——当前轮自然跑完，链节开跑前见暂停位
 *       让位，泵路径由 queue_pop 守卫拦截；暂停位随快照落盘，重启后仍保持
 *   { "type": "queue_resume", "id", "threadId"? }           → { id, type: "queue_resumed", threadId }
 *       恢复队列（v3.1）：清暂停位 + 快照广播 + 原生接力补槽（kickQueueDrain
 *       按队列长度补工人槽，逐个取队首派发，顺序与队列一致）
 *   { "type": "queue_move", "id", "requestId", "toIndex" }  → { id, type: "queue_moved", requestId }
 *       排序（v3.1）：把排队项移到 toIndex（移动后最终下标，clamp 到合法区间）；
 *       条目不存在时幂等回执成功 + 对账广播。编辑不设命令：前端组合
 *       queue_cancel + 内容退回 composer（restoreQueueItemsToComposer）
 *   { "type": "optimize_prompt", "id", "threadId"?, "sessionId"?, "jobId", "text", "model"? }
 *       → { id, type: "prompt_optimized", jobId, text, chipCount, model }
 *       提示词优化（composer 的优化按钮）：用会话当前模型发一次独立 one-shot 改写草稿，
 *       结果由前端回填输入框；芯片（`:skill[..]{..}` / `:agent[..]{..}`）经占位符掩码后
 *       表驱动还原，绝不采纳模型改写的芯片文本（见 sessions/prompt-optimize.ts）。
 *       模型解析：驻留 run > 会话偏好行（sessionId 须是真会话 id——草稿线程 id 查不到
 *       会话）> 请求携带的界面当前模型 model（过目录/凭据校验后采用；草稿期选择只活在
 *       前端内存，这是它唯一的通道）> 全局默认 > 目录默认。
 *       应答**晚于命令返回**：几秒级 provider 请求不占 mgmt 串行队列，handler 校验派活
 *       即返回，结果用同一 reqId 补发（Rust pending oneshot 按 id 配对、无超时）
 *   { "type": "optimize_cancel", "id", "jobId" }              → { id, type: "prompt_optimize_cancel", jobId }
 *       中止在飞优化：abort provider 请求；被中止任务另按其原 reqId 回
 *       { id, type: "prompt_optimize_cancelled", jobId }（优化命令的应答帧二选一）
 *   { "type": "generate_commit_message", "id", "threadId"?, "sessionId"?, "jobId", "diff", "branch"?, "recentLog"? }
 *       → { id, type: "commit_message_generated", jobId, text, model }
 *       提交信息生成（Git 面板提交框的 AI 生成按钮）：渲染层聚合本轮改动 diff
 *       （git_diff IPC 逐文件拼装、总量截断），sidecar 用会话当前模型做一次
 *       one-shot 概括。派活纪律与 optimize_prompt 同款：不占 mgmt 队列、应答
 *       晚于命令返回（同一 reqId 补发）；无 cancel——在飞时渲染层禁用按钮，
 *       重复 jobId 直接报错。diff 只来自渲染层，sidecar 不跑 git。
 *   prompt 排队（prompt-queue.ts）：队列按线程隔离，线程内上一轮未结束时到达的
 *       prompt 进该线程 FIFO 队列（多线程并行互不阻塞）；每次变更向该线程活跃
 *       请求广播 { chunk: { type: "data-queue-state", data: 全量快照 } }（前端
 *       最后快照胜出），并落 queue_state 行进 session（重启后 get_queue_state
 *       回放恢复）；线程内顺序由该线程串行链保证
 *   { "type": "ping", "id" }                                  → { id, type: "pong" }
 *   { "type": "list_sessions", "id", "includeSide"? }         → { id, type: "sessions", sessions: [...], nextOffset? }
 *       includeSide=true 时返回 kind=side_chat 的辅助会话（且不按 messageCount 过滤，
 *       空副屏也要能被副屏 runtime 列表收编）；缺省只回普通任务。
 *       服务端过滤（均先于分页执行）：workspacePath（undefined=全部，null=无 cwd，
 *       字符串=cwd/projectCwd 匹配）、hasUnread（布尔精确过滤未读）、updatedAfter
 *       （ms epoch，modified >= 该时刻；includeSessionIds 仅豁免本时间过滤）。
 *       limit/offset 分页，nextOffset 存在即表示还有下一页。
 *   { "type": "mark_session_read" | "mark_session_unread", "id", "sessionId" }
 *       → { id, type: "session_read_state", sessionId, hasUnread } + sessions_changed
 *   { "type": "list_running", "id" }                          → { id, type: "running", sessionIds: [...], turns: [{sessionId,requestId}] }
 *       当前正在跑 prompt turn 的会话清单（前端刷新/启动后水合侧边栏"运行中"指示）；
 *       turns 为会话与请求 id 齐备的子集，供前端在 webview 存储丢失时重建在飞流登记
 *   { "type": "get_subagent_activity", "id", "delegationId" } → { id, type: "subagent_activity_snapshot", record, items }
 *       子代理一次委派的运行活动快照（Task 委派的全局内存索引，delegationId 接受 ≥4 位前缀）；
 *       record = { agentName, description?, status, startedAt, completedAt?, turns, toolCalls, report? }，
 *       items = SubagentActivityItem[]（见 types.ts）；记录不存在（重启/被清理）回 error
 *   { "type": "new_session", "id", "threadId", "cwd", "model"? } → { id, type: "session", sessionId, threadId }
 *       建会话；model = 前端界面当前显示/选择的 {provider, modelId}（可选）：可用时
 *       作为会话初始模型并钉进偏好列（首轮应答与用户所见一致），不可用则按
 *       lastUsed → 默认链解析（见 sessions/resolve.resolveNewSessionModel）
 *   { "type": "fork_session", "id", "sessionId", "upToSeq"? } → { id, type: "forked", sessionId: <新会话> }
 *       分支对话：把源会话转录复制到全新 sessionId（seq 沿用、header 重写），
 *       索引行标题加「（分支）」后缀；与源会话此后再无关联。可选 upToSeq =
 *       位置分叉（消息气泡「分叉会话」）：只复制该转录 seq 及之前的行，其后
 *       仅延展同回合收尾行（非用户行/自动续跑注入行），遇真正的用户输入即止
 *   { "type": "handoff_session", "id", "sessionId", "notes"?, "archiveSource"? }
 *                                       → { id, type: "handoff_created", sessionId: <新会话>, archived }
 *       交接至新对话：把源会话压成结构化交接摘要，创建一个只带摘要、不复制
 *       历史消息的新会话（checkpoint 行 details.strategy="handoff"）；可选 notes
 *       作为摘要补充说明，archiveSource=true 时交接成功后归档源会话。
 *   { "type": "create_side_session", "id", "sessionId" }     → { id, type: "side_session_created", sessionId }
 *       划词辅助会话：复制父会话已落盘转录为 hidden 的 model-only 上下文（UI 不展示），
 *       建一个 kind=side_chat 的隐藏子会话；goal/todo/queue/pending 不继承，
 *       末尾追加上下文边界提醒。父会话必须是普通任务（副屏不能嵌套）。
 *   { "type": "promote_side_session", "id", "sessionId" } → { id, type: "side_session_promoted", sessionId }
 *       辅助会话提升为普通会话（「置顶到侧边栏」）：sessionId 与历史不变，摘掉
 *       kind=side_chat 与父会话归属（header + 索引行），此后进主列表、不再随父会话
 *       级联删除；继承的 hidden 父历史保留（模型上下文不变）。模型生成中拒绝
 *       （等待审批/提问的挂起轮可以提升，卡随转录带到主视图）；
 *       空会话（messageCount=0）拒绝——主列表不收 0 条消息的会话。
 *   { "type": "thread_snapshot", "id", "sessionId" }         → { id, type: "thread_snapshot", snapshot }（metadata.pendingRun = 崩溃恢复建议：auto 由桌面自动发 run_resume，manual 显示继续按钮，缺省不处理）
 *   { "type": "run_resume", "id", "sessionId", "runId", "source"? }     → { id, type: "run_resume", result, sessionId, runId, requestId? }（按 crashRecovery 设置恢复中断轮；source=auto 时 manual 模式拒绝；user_stop 等不恢复）
 *       PiClient 契约快照（react-pi 迁移）：JSONL 转录 → { metadata, messages, hostUiRequests?, seq?, lastError? }；
 *       messages 为 pi-ai 原生 agent 行直出（压缩检查点行重建为 compactionSummary 消息），
 *       metadata.status 以 activeTurns 为准；seq = 事件水位现读（未盖章不带）
 *   { "type": "get_history", "id", "sessionId", "tail"?, "beforeSeq"? }
 *                                       → { id, type: "history", messages, pending, firstSeq, lastSeq, hasMore }
 *       历史从 agent 消息重建，含工具部件（tool part 的 input/output 与 live 流一致）与
 *       工具图片的 data-image part（与 live 同构）；
 *       compaction 检查点行重建为 data-compaction 分隔线 part（刷新后分隔线不丢）；
 *       pending = 转录里未结算的 PendingInteraction[]（§4，刷新/重启后重建挂起卡）；
 *       tail/beforeSeq = 消息行分页窗（§6，游标 = 行 seq；缺省全量不破旧端），
 *       firstSeq/lastSeq/hasMore 为窗口元数据（空窗 first/last = null）
 *   { "type": "list_pending", "id", "sessionId" | "threadId" } → { id, type: "pending", items: PendingInteraction[] }
 *       挂起交互权威拉取（§3 回拉表 / §4）：读转录交互行配对出未结算清单，不依赖会话驻留
 *   { "type": "list_inbox", "id", "filter"?, "limit"?, "cursor"? } → { id, type: "inbox", items, counts, nextCursor? }
 *       Agent Inbox 投影（docs/agent-inbox.md §6）：审批/提问/目标/自动化/子代理/后台任务统一列表；
 *       filter.tab = action|done|archived|all，默认 action；limit 1..100，默认 50
 *   { "type": "inbox_item", "id", "itemId" } → { id, type: "inbox_item", item, detail?, stale? }
 *       按需读详情（完整审批/报告/运行记录）；源已消失时 stale=true
 *   { "type": "inbox_action", "id", "itemId", "action", "payload"? } → { id, type: "inbox_action_done", itemId, action, item, counts }
 *       动作复用既有领域函数；action 白名单按 item.actions 校验，不绕过审批/权限
 *   { "type": "inbox_update", "id", "itemIds", "patch" } → { id, type: "inbox_updated", itemIds, counts }
 *       已读/归档/稍后提醒（纯用户状态）；未结算阻塞项不可归档
 *   { "type": "inbox_external_sync", "id", "provider", "connectorId"?, "items", "complete"? }
 *       → { id, type: "inbox_external_sync_done", provider, upserted, resolved, total }
 *       宿主轮询 GitHub/GitLab/Jira/Linear 后推送的全量快照；complete=false 时只 upsert，
 *       不结算本次缺失的条目（分页未拉全不能误判为已消失）
 *   { "type": "delete_session", "id", "sessionId" }           → { id, type: "deleted" }
 *   { "type": "rename_session", "id", "sessionId", "name" }   → { id, type: "renamed" }
 *   { "type": "archive_session", "id", "sessionId", "archived" } → { id, type: "archived" }
 *       归档 / 取消归档（archived: bool）：列表项打标，正文与索引行不动；list_sessions 会带回 archived 字段
 *   { "type": "set_session_cwd", "id", "sessionId", "cwd": string }
 *                                       → { id, type: "session_cwd_set", sessionId, cwd }
 *       中途换/清会话工作目录（""=解绑，执行目录回落任务工作区会话子目录）：
 *       驻留 run 走完整换绑（重建工具/技能/提示词 + 回写索引行与 header），
 *       不驻留只写索引行与 header（下次物化自然生效）；本轮在跑时报 busy 拒绝
 *   { "type": "get_project_dirs", "id", "cwd"? }            → { id, type: "project_dirs", cwd, main, roots, dirs, projects? }
 *   { "type": "add_project_dir", "id", "cwd", "path" }      → 同款应答
 *   { "type": "remove_project_dir", "id", "cwd", "path" }   → 同款应答
 *       项目虚拟目录（多个代码工程合并成一个项目）：配置存用户本机 kv
 *       pi.projectDirs，不随仓库走；变更后驻留 run 立即重算目录/技能/提示词，
 *       并按新的分组归属广播 sessions_changed。普通任务会话（无 cwd）不适用
 *   { "type": "list_models", "id", "authedOnly"?: bool }      → { id, type: "models", models: [...], providers: [...] }
 *       models 项含 enabled 与 maxTokens/input/cost 属性（enabled=false = 已被过滤隐藏，前端自行过滤）
 *       authedOnly=true 只回已配置凭据的厂商（移动端用：全目录单帧数百 KB，iOS WS 扛不住）
 *   { "type": "set_model", "id", "provider", "modelId", "sessionId"?, "rememberAsLastUsed"?: bool }
 *                                                             → { id, type: "model", provider, modelId }
 *       sessionId 提供 = 会话定靶选择：转录 model_change 行与偏好列只落该会话（其余驻留会话不动），
 *       并把该模型记进最近使用缓存（kv pi.model.lastUsed）；
 *       缺省 = 全局默认模型变更（设置页/启动恢复）：写 kv pi.model，驻留会话中仅从未显式
 *       选过模型的即时刷 live run（不落行）。定靶形态不碰 kv/默认键——对话页选择不得
 *       漂移设置页的「默认模型」（漂移会把无记录会话的显示与运行模型一起盖掉）。
 *       rememberAsLastUsed=true（仅用户主动切换）时全局形态也更新 lastUsed；启动恢复不带该标记。
 *   { "type": "set_last_used_model", "id", "provider", "modelId" } → { id, type: "last_used_model", provider, modelId }
 *       草稿期切换（尚无 sessionId）：只更新最近使用缓存，不动默认模型
 *   { "type": "get_model", "id" }                             → { id, type: "model", provider, modelId, lastUsedProvider, lastUsedModelId }
 *       未选择时 provider/modelId 为空串（前端据此校准 UI 真值）；lastUsed 空串 = 无缓存
 *   { "type": "set_thinking", "id", "level", "sessionId"? }   → { id, type: "thinking", level }
 *       深度思考档位，与 set_model 同款双形态：sessionId 提供 = 定靶，转录 thinking_level_change
 *       行与偏好列只落该会话；缺省 = 默认档位变更：写 kv pi.thinking，仅刷从未定靶选档的驻留 run
 *   { "type": "set_thinking_maps", "id", "maps" }             → { id, type: "thinking_maps", applied }（模型级 thinkingLevelMap 覆盖整包下发）
 *   { "type": "lookup_thinking_seed", "id", "modelId" }       → { id, type: "thinking_seed", seed }
 *       按 modelId 反查内置目录的属性种子（reasoning/thinkingLevelMap/supportedThinkingLevels
 *       + contextWindow/maxTokens/input/cost 目录真值）；
 *       自定义端点与目录外新增模型的属性弹窗预填用，未命中回 null
 *   { "type": "get_personalization", "id" }                   → { id, type: "personalization", settings, paths }（个性化设置：回复风格/自定义风格列表/内置档位覆盖/称呼/人设/自定义指令；paths = 人设/指令身份文件绝对路径）
 *   { "type": "set_personalization", "id", "settings", "changed"? } → { id, type: "personalization", settings, paths }（人设/指令落全局身份文件、结构化字段含自定义风格列表与内置覆盖落 SQLite kv + 活动会话系统提示词热替换；changed = 本次真正改过的字段名数组，给出时其余字段（尤其 persona/customInstructions）以磁盘实时内容为准且不重写对应身份文件；省略 = 整包覆盖，兼容旧客户端）
 *   { "type": "get_app_mode", "id" }                          → { id, type: "app_mode", mode }（全局工作模式："work" | "code" | "design"，事实源 SQLite kv）
 *   { "type": "set_app_mode", "id", "mode" }                  → { id, type: "app_mode", mode }（落 SQLite kv + 活动会话系统提示词热替换，同 personalization；非法值回落 "code"）
 *   { "type": "get_memory", "id" }                            → { id, type: "memory", settings }（记忆设置：总开关/作用域叠加/文件检索/指定文件白名单）
 *   { "type": "set_memory", "id", "settings" }                → { id, type: "memory", settings }（落 SQLite kv + 活动会话系统提示词热替换，同 personalization）
 *   { "type": "get_ptc", "id" }                               → { id, type: "ptc", settings }（PTC 开关：run_code 是否在新会话里出现）
 *   { "type": "set_ptc", "id", "settings" }                   → { id, type: "ptc", settings }（落 SQLite kv；已有会话保持原快照，新会话生效）
 *   { "type": "get_browser", "id" }                           → { id, type: "browser", settings }（浏览器驱动开关：browser_* 工具是否可用）
 *   { "type": "set_browser", "id", "settings" }               → { id, type: "browser", settings }（落 SQLite kv 即生效，工具 execute 实时门控）
 *   { "type": "get_computer", "id" }                          → { id, type: "computer", settings }（电脑控制三项开关：enabled/foreground/observeImage）
 *   { "type": "set_computer", "id", "settings" }              → { id, type: "computer", settings }（落 SQLite kv `pi.computer`；主进程 cu_* 读同一行）
 *   { "type": "get_mirror", "id" }                            → { id, type: "mirror", settings }（访问加速：总开关/GitHub 加速前缀/git insteadOf 子开关/自定义规则）
 *   { "type": "set_mirror", "id", "settings" }                → { id, type: "mirror", settings }（落 SQLite kv 即生效，WebFetch 与 bash 的 git 注入每次调用实时读）
 *   { "type": "get_imagegen", "id" }                           → { id, type: "imagegen", settings }（文生图：总开关/默认生图模型 provider+modelId/默认尺寸）
 *   { "type": "set_imagegen", "id", "settings" }               → { id, type: "imagegen", settings }（落 SQLite kv 即生效，generate_image execute 实时门控）
 *   { "type": "get_vision_tool", "id" }                        → { id, type: "vision_tool", settings }（视觉辅助：see_image 工具开关。关闭=默认：不注册工具、不做图片占位替换，提示词与未引入前逐字节一致）
 *   { "type": "set_vision_tool", "id", "settings" }            → { id, type: "vision_tool", settings }（落 SQLite kv 即生效；enable 翻转时重建活动会话工具表，见 sessions/resolve.ts reloadVisionTools）
 *   { "type": "get_websearch", "id" }                          → { id, type: "websearch", settings, keys, presets, defaults }（网页搜索：总开关/单一服务/单次超时；keys 只回 hasKey+掩码）
 *   { "type": "set_websearch", "id", "settings" }              → { id, type: "websearch", settings, keys, presets, defaults }（落 SQLite kv；enabled 翻转时重建活动会话工具表）
 *   { "type": "set_websearch_key", "id", "providerId", "apiKey"?, "clear"? } → { id, type: "websearch_key", providerId, hasKey, masked }（apiKey 留空且未 clear = 保持原值）
 *   { "type": "test_websearch", "id", "query"?, "apiKey"?, "settings"?, "cwd"? } → { id, type: "websearch_tested", result }（草稿配置实时测试，不落库、不回显 key）
 *   { "type": "list_secrets", "id" }                          → { id, type: "secrets", entries, enabled, bindings, cipher }（密钥清单**只回名字与掩码**；cipher = 主密钥保护方式 system-keychain / local-key-file / unavailable）
 *   { "type": "save_secret", "id", "name", "scope", "value"?, "skills"?, "cwd"? } → 刷新后的密钥清单
 *       value 留空 = 只改绑定不改值（编辑弹窗不回填明文）；skills 给出即整条替换该名字的技能白名单；scope = "global"|"workspace"（workspace 需 cwd）
 *   { "type": "delete_secret", "id", "name", "scope", "cwd"? } → 刷新后的密钥清单（连带摘掉该名字的绑定）
 *   { "type": "save_secret_bindings", "id", "enabled"?, "bindings"? } → 刷新后的密钥清单（总开关 + 绑定整包覆盖，落 SQLite kv）
 *       绑定语义见 secrets/secrets.ts：技能白名单 ["*"] = 任意 bash 调用，空数组 = 不注入（默认拒绝）
 *   { "type": "get_observability", "id" }                     → { id, type: "observability", settings }（可观测性导出配置：OTLP 端点/鉴权头/采样率/脱敏）
 *   { "type": "set_observability", "id", "settings" }         → { id, type: "observability", settings }（落 SQLite kv 即生效，otlp-exporter 实时门控）
 *   { "type": "test_observability", "id", "settings"? }       → { id, type: "observability_tested", result }（探针 span 试发：settings 缺省用当前配置，10s 超时）
 *   { "type": "get_hooks", "id" }                             → { id, type: "hooks", hooks: [...] }（Claude Code 式生命周期钩子配置，见 hooks.ts）
 *   { "type": "set_hooks", "id", "hooks": [...] }             → { id, type: "hooks_saved" }（全量覆盖，落 SQLite kv；PreToolUse/PermissionRequest 在工具调用/审批路径同步生效）
 *   { "type": "get_capabilities", "id", "sessionId"? }        → { id, type: "capabilities", lifecycle, settings, items: [...], failures: [...] }（能力装配层诊断：开关、参数、贡献统计与安装失败原因，见 agent/assembly）
 *   { "type": "set_capabilities", "id", "settings" }          → { id, type: "capabilities", ... }（全量覆盖 { enabled, params }，落 SQLite kv，全局生效不接受 sessionId；活跃会话下一轮生效，个别 run 重建失败时响应带 reloadFailures）
 *   { "type": "get_auto_review", "id" }                       → { id, type: "auto_review", settings }（AI 审查档的配置：审查模型覆盖与超时，见 permissions/auto-review.ts）
 *   { "type": "set_auto_review", "id", "settings" }           → { id, type: "auto_review", settings }（全量覆盖，落 SQLite kv；非法字段剔除，超时钳制 [5s, 120s]）
 *   { "type": "get_question_settings", "id" }                 → { id, type: "question_settings", settings: { defaultMode, goalMode, planMode } }（Question 等待策略：block/skip/auto，见 tools/question-settings.ts）
 *   { "type": "set_question_settings", "id", "settings" }     → { id, type: "question_settings", settings }（全量覆盖，落 SQLite kv；非法档位逐项回落默认）
 *   { "type": "get_message_stream_settings", "id" }            → { id, type: "message_stream_settings", settings: { showReasoning } }（消息流显示：关闭 showReasoning 时每轮只保留第一条思考，见 tools/message-stream-settings.ts）
 *   { "type": "set_message_stream_settings", "id", "settings" } → { id, type: "message_stream_settings", settings }（全量覆盖，落 SQLite kv；非法值回落默认）
 *   { "type": "get_subagent_settings", "id" }                 → { id, type: "subagent_settings", settings: { maxConcurrency, backgroundTasksEnabled, backgroundTaskReport, crashRecovery } }（智能体运行设置，见 subagent/settings.ts、durability/settings.ts）
 *   { "type": "set_subagent_settings", "id", "settings" }     → { id, type: "subagent_settings", settings }（全量覆盖，落 SQLite kv；缺省字段保留现值）
 *   { "type": "list_memory_files", "id", "cwd"? }             → { id, type: "memory_files", scopes: { global, workspace } }
 *       两作用域记忆目录路径与文件清单（工作区未选时 workspace 为 null）；设置 → 记忆页渲染用
 *   { "type": "read_memory_file", "id", "scope", "cwd"?, "file" } → { id, type: "memory_file", file, content }
 *       读单个记忆文件（相对记忆目录，允许 daily/...；路径越界回 missing）；设置页点开文件预览/编辑用
 *   { "type": "write_memory_file", "id", "scope", "cwd"?, "file", "content" } → { id, type: "memory_file_saved", scope, file, bytes }
 *       保存设置页编辑的记忆文件（整体覆盖，根级 .md），成功后热替换活动会话提示词
 *   { "type": "list_memory_versions", "id", "scope", "cwd"?, "file" } → { id, type: "memory_versions", file, versions: [{ id, ts, source, bytes }] }
 *       该文件的版本史清单（最新在前；来源 page/agent/external/restore/delete，见 agent/memory.ts）
 *   { "type": "read_memory_version", "id", "scope", "cwd"?, "file", "versionId" } → { id, type: "memory_version", file, versionId, content }
 *   { "type": "restore_memory_version", "id", "scope", "cwd"?, "file", "versionId" } → { id, type: "memory_version_restored", scope, file, bytes, versionId }
 *       把该版内容写回（来源 restore，写回本身也进历史）并热替换活动会话提示词
 *   { "type": "delete_memory_version", "id", "scope", "cwd"?, "file", "versionId" } → { id, type: "memory_version_deleted", file, versionId }
 *   { "type": "trash_memory_file", "id", "scope", "cwd"?, "file" } → { id, type: "memory_file_trashed", scope, file, trashId }
 *       删除 = 移入 <记忆目录>/.trash（可恢复）；删除前留一版历史，删后热替换活动会话提示词
 *   { "type": "list_memory_trash", "id", "scope", "cwd"? } → { id, type: "memory_trash", scope, entries: [{ id, name, ts, bytes }] }
 *   { "type": "restore_memory_trash", "id", "scope", "cwd"?, "trashId" } → { id, type: "memory_trash_restored", scope, file, trashId }（同名占用即拒）
 *   { "type": "delete_memory_trash", "id", "scope", "cwd"?, "trashId" } → { id, type: "memory_trash_deleted", scope, trashId }（连同该文件的版本史）
 *   { "type": "empty_memory_trash", "id", "scope", "cwd"? } → { id, type: "memory_trash_emptied", scope, removed }
 *   { "type": "checkpoint_status", "id", "sessionId", "cwd", "turnId" } → { id, type: "checkpoint_status", sessionId, cwd, turnId, shared, files: [{ root, rel, primary, status, additions, deletions, exact, undoable }] }
 *       本轮结构化编辑（write/edit）的所有权清单（见 checkpoint/store.ts）：主根文件按 rel 匹配影子仓库 diff 行，
 *       项目附加根文件（primary=false）单列；只给 undoable 的文件挂单文件回滚。shared = 本轮与同 cwd
 *       其它会话并发过（影子仓库整仓 diff 不可归因，桌面只展示本会话编辑的文件并禁用整轮撤销）
 *   { "type": "turn_shot_read", "id", "sessionId", "ref" } → { id, type: "turn_shot_read", sessionId, ref, base64, mimeType } | { …, error: "no-shot" }
 *       轮尾截图按需取回（浏览器轮尾截图卡）：ref 来自 data-turnShot 帧，只认本会话
 *       turn-shots 目录内的 basename（sessions/turn-shots.ts），越界/缺失 error 应答
 *   { "type": "checkpoint_diff", "id", "sessionId", "cwd", "turnId", "rel", "root"? } → { id, type: "checkpoint_diff", ..., original, current, binary, tooLarge, exact } | { ..., error: "no-diff" }
 *   { "type": "checkpoint_undo", "id", "sessionId", "cwd", "turnId", "rel", "root"? } → { id, type: "checkpoint_undone", sessionId, turnId, root?, rel, ok, error? }
 *       单文件回滚到该轮首次编辑前的基线；root 省略 = 会话 cwd（兼容旧端）。第三方动过/无边界/符号链接一律拒绝
 *   { "type": "list_subagents", "id", "cwd"? }                → { id, type: "subagents", agents, workspaceCwd, diagnostics }
 *   { "type": "save_subagent", "id", "scope", "cwd"?, ("definition"|"raw"), "name"?, "avatar"? } → 校验后写 <app_data>/subagents 或 <cwd>/.kova/subagents 的 YAML（scope=builtin 时写 kv 自定义覆盖，必须带原名且不可改名）+ 热重载 → 同款 subagents 应答（name=编辑前原名，改名时清旧文件；avatar 随保存按最终名字落 kv，空串=清除，不传=不动）
 *   { "type": "delete_subagent", "id", "scope", "name", "cwd"? } → 删文件（scope=builtin 时清除 kv 覆盖、恢复出厂定义）+ 热重载 → 同款 subagents 应答
 *   { "type": "set_subagent_enabled", "id", "scope", "name", "cwd"?, "enabled" } → 开关落 kv + 热重载 → 同款 subagents 应答
 *   { "type": "set_subagent_model", "id", "scope", "name", "cwd"?, "model" } → 模型覆盖落 kv（"provider/modelId"，空串=清除）+ 热重载 → 同款 subagents 应答；只读层（内置/插件）靠它选模型
 *   { "type": "set_subagent_avatar", "id", "scope", "name", "cwd"?, "pluginId"?, "avatar" } → 头像落 kv（"builtin:<id>"——Clay/Aora 预设——或 image data URL，空串=清除）→ 同款 subagents 应答；纯展示层不重载工具组
 *   { "type": "automation_list", "id" }                        → { id, type: "automation_list", tasks }
 *   { "type": "automation_save", "id", "task" }                → 无 task.id 建 / 有则全量覆盖（排期经 resolveScheduledTaskDefinition 校验）→ automation_list 应答
 *   { "type": "automation_delete", "id", "taskId" }            → 删任务 → automation_list 应答
 *   { "type": "automation_set_enabled", "id", "taskId", "enabled" } → 开关排期 → automation_list 应答
 *   { "type": "list_triggers", "id" }                          → { id, type: "triggers", triggers }
 *   { "type": "save_trigger", "id", "trigger" }                → 建/改触发器（webhook 新建时 secret 由 sidecar 生成）→ triggers 应答
 *   { "type": "delete_trigger", "id", "triggerId" }            → 删触发器 → triggers 应答
 *   { "type": "set_trigger_enabled", "id", "triggerId", "enabled" } → 开关触发器 → triggers 应答
 *   { "type": "regenerate_trigger_secret", "id", "triggerId" } → { id, type: "trigger_secret", triggerId, secret, triggers }
 *   { "type": "test_trigger", "id", "triggerId" }              → 手动触发一次（manual 上下文）→ triggers 应答
 *   { "type": "automation_trigger_fire", "id", "taskId", "trigger" } → 宿主事件触发（dev 进程内模式；production 宿主直连调度器）→ { id, type: "automation_trigger_fired", task }
 *   { "type": "automation_run_now", "id", "taskId" }           → 立即触发一次（结果经 automation_run_done 自发帧）→ automation_list 应答
 *   { "type": "automation_history_delete", "id", "taskId", "entryIds"? | "all"? } → 删运行记录条目（entryIds 单/多条，all:true 清空；不级联会话）→ automation_list 应答
 *   { "type": "automation_preview", "id", "scheduleType", "schedule", "count"? } → { id, type: "automation_preview", runs } 或 { id, type: "automation_preview", error }（排期校验红字提示，不占调度器）
 *   { "type": "automation_templates", "id" }                   → { id, type: "automation_templates", templates }（预置模板清单，见 automation/templates.ts）
 *   { "type": "list_skills", "id", "cwd"? }                   → { id, type: "skills", skills, workspaceCwd, diagnostics }
 *       技能清单（<cwd>/.kova/skills、<app_data>/skills 可编辑 + 生态 .agents/skills 只读合并，
 *       同名遮蔽 工作区>生态·工作区>系统>生态·用户）；设置 → 技能页渲染用
 *   { "type": "save_skill", "id", "scope", "cwd"?, ("definition"|"raw"), "fallbackName"?, "name"? }
 *       scope = "system"（<app_data>/skills，平铺 .md）| "workspace"（<cwd>/.kova/skills）
 *             | "compat"（~/.agents/skills，固定 <name>/SKILL.md 目录式，与生态工具共享）
 *                                                            → 校验后落盘 + 热重载 → 同款 skills 应答
 *       （name=编辑前原名，改名时清旧文件；生态层自身在设置页仍只读，仅市场安装写入）
 *   { "type": "delete_skill", "id", "scope", "name", "cwd"? } → 删文件 + 热重载 → 同款 skills 应答
 *   { "type": "set_skill_enabled", "id", "scope", "name", "cwd"?, "enabled" } → 开关落 kv + 热重载 → 同款 skills 应答
 *   { "type": "set_skills_enabled", "id", "targets": [{ "scope", "name" }...], "cwd"?, "enabled" }
 *       批量开关（设置页「全部启用 / 全部关闭」快捷）：targets 整表置为目标状态、一次性落盘 + 热重载 → 同款 skills 应答
 *   —— 设计主题（awesome-design-md 品牌风格 DESIGN.md；内置 zip 包随版本解压同步，
 *      用户层 <app_data>/design-md/user 可编辑，同名用户主题遮蔽内置；见 design-md/）——
 *   { "type": "list_design_themes", "id", "threadId"?, "sessionId"? } → { id, type: "design_themes", entries, version, builtinCount, userCount, error, active? }
 *       主题清单（内置层来自 zip catalog + 遮蔽标记；用户层现扫目录；带 threadId 回该会话当前选中 active）；
 *       设置页与 composer 胶囊渲染用
 *   { "type": "get_design_theme", "id", "ref": { "scope", "id" } } → { id, type: "design_theme_doc", ref, entry, doc }
 *       主题全文（user = 磁盘原文含 frontmatter；builtin = 包内 DESIGN.md 原文）：编辑回填/预览/fork 另存用
 *   { "type": "save_design_theme", "id", ("definition"|"raw"), "fallbackName"?, "themeId"? }
 *       → 校验后写用户层 <slug>.md + 刷快照 + 活动会话主题句热替换 → { id, type: "design_theme_saved", ref, entries, ... }
 *       themeId = 改名编辑目标的业务 id（裸 id 被协议 reqId 占用，WS 通道会覆写，同 save_model_provider 的 providerId；改名后旧 id 引用自动重映射）
 *   { "type": "delete_design_theme", "id", "scope": "user", "themeId" } → 删文件 + 一切引用（未驻留偏好列/驻留 run/最近使用）收口为不使用 + 热替换 → 同款 design_themes 应答（内置不可删）
 *   { "type": "set_design_theme", "id", "threadId", "sessionId"?, "cwd"?, "theme": { "scope", "id" } | null }
 *       会话级选中（composer 胶囊）：null = 显式不使用主题（偏好列落 ""，不再回落最近使用）；
 *       只重排该会话提示词 + 落 sessions.design_theme 列与最近使用 kv → { id, type: "design_theme_set", sessionId, theme }
 *   —— 多窗口/远程同步（无 id 自发通知帧，Rust pi-chunk-batch 原样广播 + remote.rs 白名单）：
 *   { "type": "design_themes", entries, ... }      save/delete 后推新清单（发起方另有带 id 应答，推送幂等）
 *   { "type": "design_theme_set", "threadId", "sessionId", "theme" }
 *       set 选中后推该线程新值；save 改名/delete 收口波及的驻留线程也逐线程推此帧
 *   —— 插件系统（市场页「已装插件」；插件清单探测 .kova-plugin/.claude-plugin/.codex-plugin，
 *      四类组件 skills/mcpServers/hooks/subagents 垫底合并，见 plugins.ts）——
 *   { "type": "list_plugins", "id", "cwd"? }                  → { id, type: "plugins", plugins, workspaceCwd }
 *       已装插件清单（含组件摘要/开关/诊断；scope="plugin" 条目不进 skills/mcp/subagents 设置页清单；
 *       components.panels = UI 面板贡献清单：{ id, title, icon?, opens, permissions }）
 *   { "type": "get_plugin_panel_asset", "id", "pluginId", "panelId" } → { id, type: "plugin_panel_asset", contentType, base64, rev }
 *       UI 插件面板入口 HTML（sandboxed iframe 的 blob 数据源）；未装/禁用/面板不存在回 error，
 *       rev = 文件 mtime+size 签名（前端 iframe 重载与文档 rev 协商判据）
 *   { "type": "get_plugin_panel_rev", "id", "pluginId", "panelId" } → { id, type: "plugin_panel_rev", pluginId, panelId, rev|null, linked }
 *       入口指纹的轻量查询（只 stat 不读文件）：宿主对 linked（链接装/dev）面板轮询此消息，
 *       rev 变了即重取资产热重载 iframe；rev=null 表示面板当前不可用
 *   { "type": "set_plugin_enabled", "id", "pluginId", "enabled", "cwd"? } → 插件级开关落 kv + 四链全量热重载 → 同款 plugins 应答
 *   { "type": "uninstall_plugin", "id", "pluginId", "cwd"? }  → 删物化目录 + 清 kv + 热重载 → 同款 plugins 应答
 *   { "type": "list_marketplaces", "id" }                     → { id, type: "marketplaces", marketplaces }
 *   { "type": "add_marketplace", "id", "mtype": "directory"|"git", ("path"|"repo") } → 受理（见下）
 *   { "type": "remove_marketplace", "id", "marketplaceId" }   → 删登记（不卸载已装插件）→ marketplaces 应答
 *   { "type": "refresh_marketplace", "id", "marketplaceId" }  → 受理
 *   { "type": "install_plugin", "id", "marketplaceId", "name", "cwd"?, "link"? } → 受理
 *       link=true 链接安装（cache 条目 symlink 指源目录，仅目录市场）；缺省保持现有模式
 *       受理应答 { id, type: "plugin_op_accepted", opId, op }；git clone 等耗时操作在后台执行，
 *       完成后自发 { "type": "plugin_op_result", opId, op, ok, ("plugins"/"marketplaces")?, "errorText"? } 帧
 *       （组件开关走 set_skill_enabled/set_mcp_server_enabled/set_subagent_enabled，scope/layer="plugin" 时必带 pluginId）
 *   { "type": "list_mcp_servers", "id", "cwd"? }             → { id, type: "mcp_servers", servers, workspaceCwd, diagnostics }
 *       MCP 服务器清单（系统 ~/.kova/mcp.json + 工作区 .mcp.json/.kova/mcp.json 合并，
 *       含每台连接状态）；设置 → MCP 页渲染用
 *   { "type": "save_mcp_server", "id", "layer", "cwd"?, ("definition"), "name"?,
 *     "secretEnv"?: [{envName,name,scope:"global"}], "secretBindingHash"? }
 *       → 校验后写系统/工作区覆盖文件 + 断连重载 → 同款 mcp_servers 应答
 *       （name=编辑前原名，改名时清旧条目；secretEnv 空数组=解除绑定；
 *        secretBindingHash 是打开编辑器时的 configHash，配置变了且未重新提交时
 *        旧绑定会被丢弃而不是续到新命令上）
 *   { "type": "delete_mcp_server", "id", "layer", "name", "cwd"? } → 删条目 + 断连 → 同款应答
 *   { "type": "reload_mcp_connections", "id", "cwd"? } → 按 cwd 启用集合 diff 连接池（workspace 切换/外部改文件后重调）→ 同款应答
 *   { "type": "set_mcp_server_enabled", "id", "layer", "name", "cwd"?, "enabled" } → 开关落 kv + 断连重载 → 同款应答
 *   { "type": "test_mcp_server", "id", "layer", "name", "cwd"? } → { id, type: "mcp_server_test", status }
 *   { "type": "get_mcp_server_tools", "id", "name", "cwd"? } → { id, type: "mcp_server_tools", name, tools }
 *     （工具清单：优先元数据缓存，缺失才握手——展开懒服务器可能等几秒）
 *   { "type": "list_mcp_resources", "id", "name", "cwd"? } → { id, type: "mcp_resources", name, resources, resourceTemplates, capabilities }
 *   { "type": "read_mcp_resource", "id", "name", "uri", "cwd"? } → { id, type: "mcp_resource_content", name, uri, text, truncated?, originalBytes }
 *   { "type": "list_mcp_prompts", "id", "name", "cwd"? } → { id, type: "mcp_prompts", name, prompts, capabilities }
 *   { "type": "get_mcp_prompt", "id", "name", "prompt", "args"?: Record<string,string>, "cwd"? }
 *       → { id, type: "mcp_prompt", name, prompt, description?, messages, text, truncated? }
 *     （资源/Prompt 均优先读缓存；缺失才握手。text/blob 已由 sidecar 截断/脱敏，
 *       二进制 blob 只回占位文本，不把 base64 塞进管理协议）
 *   { "type": "authorize_mcp_server", "id", "name", "cwd"? } → 受理
 *       HTTP 服务器 OAuth 2.1 授权（两段式）：受理应答
 *       { id, type: "mcp_auth_started", name, "authUrl"?, "browserOpened"?, status }——
 *       只等授权链接生成即刻返回（浏览器拉起成败如实回报，browserOpened=false 时
 *       前端把 authUrl 呈现给用户手动打开）；用户在浏览器批准可达数分钟，完成后
 *       自发 { "type": "mcp_auth_result", name, ok, "errorText"?, servers, workspaceCwd, diagnostics } 帧
 *   { "type": "revoke_mcp_server_auth", "id", "name", "cwd"? } → { id, type: "mcp_servers", ... }
 *       取消 OAuth 授权：清掉该服务器 URL 的存量凭据并断开（下次握手回到 needsAuth）
 *   { "type": "get_mcp_audit_log", "id", "name"?, "limit"? } → { id, type: "mcp_audit_log", events }
 *       观测审计事件（连接/断开/调用/截断/授权/健康探测，跨重启持久，时间升序）
 *   { "type": "usage_stats", "id" }                           → { id, type: "usage_stats", stats }（全局使用统计：增量物化到 SQLite 后从库聚合）
 *   { "type": "trace_query", "id", "sessionId", "limit"?, "detail"? } → { id, type: "trace_query", runs }（Agent 调用轨迹：traces/<sessionId>.jsonl 的末尾 limit 个 run，文件序即时间序；limit 默认 50 上限 200。detail:false 去掉 span 正文，只回结构/时序/attrs，供输出速度等轻量查询）
 *   { "type": "trace_live_query", "id", "sessionId" }         → { id, type: "trace_live_query", runs }（在飞的 run：traces/<sessionId>.live.jsonl 按 traceId 分组拼回。返回的记录 partial=true；outcome.reason="interrupted" 表示进程中断的残留，无 outcome 表示正在跑。与 trace_query 分开是为了只读小文件，供面板按秒轮询）
 *   { "type": "get_todo_state", "id", "threadId", "sessionId"? } → { id, type: "todo_state", tasks, nextId }（任务清单水合，只读）
 *     tasks 项形状：{ id, subject, description?, activeForm?, status, priority }，priority 缺失按 medium
 *   { "type": "get_bg_tasks", "id", "threadId", "sessionId"? } → { id, type: "bg_tasks", tasks }（后台任务台账水合，只读；先与宿主任务表对账，实时增量走 thread_event 同名事件）
 *   { "type": "stop_bg_task", "id", "threadId", "taskId" }    → { id, type: "bg_task_stop_result", ok: true }（快速查看「停止」按钮：停单个后台任务；结算走本地台账 + bg_task_exit 推送幂等，失败抛错转错误应答）
 *   { "type": "stop_subagent", "id", "delegationId" }         → { id, type: "subagent_stop_result", delegationId, ok: true }（面板/Inbox 急停一条子代理委派，detached 后台任务的常规停止入口；已终态幂等 ok，失败抛错转错误应答）
 *   宿主 → sidecar 自发帧：{ "type": "bg_task_exit", threadId, taskId, exitCode, stopped, command?, source?, startedAt? }（后台进程退出实时结算，无应答）
 *   { "type": "get_commands", "id", "cwd"? } → { id, type: "commands", commands }（自定义命令清单：.kova/commands 工作区/全局/内置，composer `/` 菜单用）
 *   { "type": "get_provider_filter", "id", "provider" }       → { id, type: "provider_filter", provider, models: string[] | null }
 *       models = 勾选（可见）的模型 id；null = 无过滤记录（目录全可见）
 *   { "type": "set_provider_filter", "id", "provider", "models": string[] } → { id, type: "provider_filter", provider, models }
 *       写 models 表行（enabled 位切换，属性覆盖保留）；空数组 = 清除该 provider 的全部行；
 *       目录外的 modelId（内置厂商手动新增）按行挂进目录
 *   { "type": "update_model", "id", "provider", "modelId", name?, reasoning?, contextWindow?, maxTokens?, input?, cost?, promptCache? }
 *                                                             → { id, type: "model_updated", provider, modelId }
 *       消息里携带的字段写入 models 表（null = 重置为继承内置值；未携带 = 保留现值）并原地应用到目录；
 *       promptCache = {short?,long?} 秒（缓存保活的 TTL 声明；非法形状整体按 null 重置）；
 *       目录外的 modelId 同样会挂载为新增模型
 *   { "type": "set_credential", "id", "provider", "apiKey", "env"? }  → { id, type: "credential", provider }
 *       env = 非密钥补充字段（如 Cloudflare 网关的 Account/Gateway ID，pi-ai 解析凭据必需）；
 *       只收非空字符串键值对，携带即整体替换（可传 {} 清空）；apiKey 允许为空 = 只更新 env
 *   { "type": "list_credentials", "id" }                      → { id, type: "credentials", credentials: [...] }
 *       credentials[].env = 已存补充字段（非密钥，明文回传供编辑弹窗预填）
 *   { "type": "delete_credential", "id", "provider" }         → { id, type: "credential_deleted", provider }
 *   { "type": "fetch_models", "id", "baseUrl", "apiKey", "api", "providerId"? } → { id, type: "fetched_models", models: [...] }
 *       api = openai-chat | openai-responses | anthropic-messages，决定列表端点与鉴权方式
 *       apiKey 留空 + providerId = 用已存凭据（编辑弹窗不回填明文 key）
 *   { "type": "add_custom_provider", "providerId"?, "name", "baseUrl", "apiKey", "api", "autoDiscover"?, "models": [{ "id", ... }] }
 *                                                             → { id, type: "custom_provider", provider }
 *       providerId = 编辑目标的业务 id（协议 reqId 占用了 "id" 字段，故改名）；缺省为新建
 *       autoDiscover = 动态模型发现开关（缺省 false）：注册合并发现缓存里的 AUTO
 *       模型，保存后按新鲜期后台补发现（见 docs/dynamic-model-discovery.md）
 *   { "type": "list_custom_providers", "id" }                 → { id, type: "custom_providers", providers: [...] }
 *       providers[].apiKeyMasked = 掩码（****+后4位）；明文 key 不回传渲染进程
 *       providers[].autoDiscover 开启时 models 追加 auto:true 的 AUTO 模型（编辑弹窗只列手写行）
 *   { "type": "refresh_dynamic_models", "id", "provider" }    → { id, type: "dynamic_models_refreshed", provider, added, removed, total }
 *       强制刷新动态发现并重注册（服务卡片刷新按钮）；两段式，网络完成走迟到帧。
 *       仅对已启用且 autoDiscover 的服务有效
 *   自发通知帧（无 id，宿主广播）：{ "type": "dynamic_models_updated", provider, added, removed, total, source }
 *       source = save | startup；前端据此重拉 list_custom_providers + toast
 *   { "type": "scan_provider_imports", "id" }                 → { id, type: "provider_import_candidates", candidates, sources }
 *       只读：扫本机其它外部 AI 工具的配置，列出可导入的模型服务。
 *       candidates[].apiKey 是明文（写钥匙串必需），只在导入弹窗内使用、掩码展示；
 *       sources[] 如实回报每个来源"找到 / 不存在 / 解析失败+原因"。写入仍走 add_custom_provider。
 *   { "type": "toggle_custom_provider", "id", "provider", "enabled" } → { id, type: "custom_provider_toggled", provider, enabled }
 *   { "type": "set_mode", "id", "threadId", "sessionId"?, "mode" }       → { id, type: "mode_changed", mode, planning }
 *       mode = agent | plan；切换会热替换工具集与系统提示词
 *   { "type": "get_planning_state", "id", "threadId", "sessionId"? }     → { id, type: "planning_state", mode, planning }
 *       拉取当前模式快照（前端刷新/切线程后恢复模式选择器用）
 *   { "type": "tool_confirm", "id", "threadId", "sessionId"?, "approvalId", "approved", "remember"?, "rememberScope"?, "reason"? }
 *     → { id, type: "tool_confirmed", approvalId }
 *     remember = 用户点的是「允许并记住」：把这次要写的目录写进本机可写根清单
 *     （<cwd>/.kova/permissions.local.json），之后该目录不再询问。只对带可写根
 *     上下文的审批有意义（workspace-write 档的 write/edit），其余忽略。
 *     rememberScope = MCP 审批的记住作用域：session（本会话内存）/ project
 *     （local 文件，默认）/ user（~/.kova/permissions.json，所有项目）。
 *     reason = 拒绝时填写的修改意见（trim 后截断 4000 字符）。plan_exit 用它区分
 *     两条拒绝路径：有意见 = 留在 plan 同轮修订后再次申请（不 abort）；
 *     无意见 = 按停止处理（abort 本轮，计划文件保留）。
 *       结算逐工具审批（bash/write/edit 执行前）与 plan_exit 的模式退出确认
 *       （prompt 流内 data-toolApproval chunk 发起）
 *   { "type": "question_answer", "id", "threadId", "questionId", "answers": [{ questionId, selectedIds, otherText?, skipped? }] } → { id, type: "question_answered", questionId }
 *       结算 Question 工具的挂起提问（prompt 流内 data-question chunk 发起，前端 AskUserQuestions 卡片作答）
 *   { "type": "question_partial", "id", "threadId", "questionId", "answers": [{ questionId, selectedIds, otherText?, skipped? }], "cancelled"? } → { id, type: "question_partial_saved", questionId, ok, expiresAt?, cancelled? }
 *       保存中间答案并重置目标宽限计时（不结算）；cancelled:true = 快通道取消结算（关闭卡片不等管理队列）；ok=false = 提问已结算/已超时，前端忽略即可
 *   { "type": "context_info", "id", "threadId", "sessionId"? } → { id, type: "context_info", ... }
 *       上下文面板读数：容量/阈值/消息/系统提示词/工具占用 + 平均缓存命中率（现算，零持久化）
 *   { "type": "compact", "id", "threadId", "sessionId"? }     → { id, type: "compacted", generation, tokensBefore, summarized }
 *       手动压缩上下文（仅空闲回合边界；prompt 运行中拒绝）
 *   { "type": "test_provider", "id", "baseUrl", "apiKey", "api", "model", "providerId"? } → { id, type: "tested", ok: true }
 *       apiKey 留空 + providerId = 用已存凭据（编辑弹窗不回填明文 key）
 *   { "type": "delete_custom_provider", "id", "provider" }    → { id, type: "custom_provider_deleted", provider }
 *   prompt 流内模式推送：{ id, chunk: { type: "data-planningState", data: { mode, approvalLevel, planning } } }
 *                 委派绑定：{ id, chunk: { type: "data-subagentDelegation", data: { toolCallId, delegationId, agentName, description? } } }
 *                 （Task 工具启动委派时发起：前端把消息里的 Task 行绑到 delegationId，点击开面板「子智能体」tab）
 *                 审批请求：{ id, chunk: { type: "data-toolApproval", data: { approvalId, toolCallId, toolName, input } } }
 *                 （toolName = plan_exit 时 input 带 { rationale, title, markdown, filePath }，前端渲染计划审批卡）
 *                 交互结算广播：{ id, chunk: { type: "data-interactionResolved", data: { interactionId, resolution } } }
 *                 （pending-interactions 台账结算点统一补发：发起卡片的 data-* chunk 行在 Rust
 *                   重放缓冲里，刷新重放会复活已结算的卡；本帧入同一条缓冲让重放序列 begin→
 *                   resolved 收敛为空，question/逐工具/MCP/plan_exit 四类挂起卡通治。
 *                   无活跃请求时不发，转录行始终是事实源）
 *                 面板唤起：{ id, chunk: { type: "data-panelOpen", data: { type: "browser", url?, tabId? } } }
 *                 （browser_* 工具动作时发起：前端把该会话的浏览器标签保活挂载并激活
 *                   ——带 tabId 时激活那个标签（多标签定靶），否则同型复用一个浏览器标签；
 *                   后台会话只落桶，不抢用户当前视线。标签层工具 browser_tabs /
 *                   browser_open_tab / browser_close_tab / browser_focus_tab 不发本帧，
 *                   改由主进程 browser:tab-op 事件驱动渲染端）
 *                 面板唤起（文件）：{ id, chunk: { type: "data-panelOpen", data: { type: "file", path, cwd } } }
 *                 （open_file 工具发起；path = workspace 相对路径或绝对路径，前端把「文件」tab
 *                   推到前台、按磁盘实时模式加载，与文件树点击同款）
 *                 工具图片投影：{ id, chunk: { type: "data-image", id: "img-<toolCallId>-<n>", data: PiImagePartData } }
 *                 （tool_execution_end 里 ≤2MiB 栅格 image 块随流投影，data 见 types.ts；
 *                   get_history 按同 id 重建同构 part，闸门与拼装单点在 image-parts.ts）
 *                 轮尾截图：{ id, sessionId, chunk: { type: "data-turnShot", data: { turnId?, ref, mimeType, bytes, width?, height?, url? } } }
 *                 （agent_end 里本轮用过 browser_* 工具时对激活标签补拍，字节落 sessions/
 *                   turn-shots 目录、帧只带 ref，采集与失败静默见 turn-shot-capture.ts；
 *                   渲染端按 turnId 与检查点条目配对、经 turn_shot_read 按需取回）
 *
 * prompt 流（stdout）：{ "id": "<reqId>", "chunk": { ...AI SDK UIMessageChunk } }
 *   状态同步 chunk（data-queue-state / data-planningState）行形加盖事件水印：
 *   { "id", "chunk", "sessionId", "eventSeq" }——eventSeq 是 per-session 单调
 *   号（protocol/event-seq.ts），只给确认写出的帧盖章；桌面端检缺口回拉权威
 *   接口（get_queue_state / get_planning_state），见设计文档 §3。
 *
 * 自发通知（stdout，无 id，宿主原样广播给所有前端）：
 *   { "type": "session_state", "sessionId", "phase": "running"|"idle"|"evicted",
 *     "eventSeq" }
 *       派生相位帧（设计文档 §2）：驻留表/activeTurns 的投影，随物化/轮起止/
 *       驱逐广播；缺口回拉 list_running。取代 turn_changed（旧帧保留一版本周期）
 *   { "type": "context_changed", "sessionId", "usedTokens", "threshold",
 *     "contextWindow", "cacheHitRatio", "eventSeq" }
 *       上下文读数变化推送（设计文档 §7）：轮次收尾点现算，桌面占用环镜像直更；
 *       盖事件水印，缺口回拉 context_info
 *   { "type": "turn_changed", "sessionId": "...", "active": true|false }
 *       某会话一轮 turn 开跑/收尾；发起方未带 sessionId 的轮次不广播
 *   { "type": "sessions_changed", "op": "created"|"updated"|"deleted", "sessionId" }
 *       会话清单变更（新建落行/首条消息落盘/分叉/删除/改名/归档/截断/换目录）：
 *       前端防抖整表 reload，跨端（移动↔桌面↔网页）会话列表实时同步；契约见
 *       pi-protocol notifications.ts，WS 网关白名单同步转发（remote.rs）
 *   { "type": "subagent_activity", "delegationId": "...", "item": SubagentActivityItem }
 *       子代理运行活动（思考/正文增量、工具起止、轮次、结算终态）；父 turn 已结束后
 *       后台委派继续广播；前端 store 按 delegationId 归并，面板 tab 流式渲染
 *   { "type": "automation_fired", "taskId", "taskName", "taskType", "runId", "firedAt" }
 *       定时任务触发开始运行（调度器 onTaskStarted 钩子，见 automation/runtime.ts）
 *   { "type": "automation_run_done", "taskId", "taskName", "runId", "ok",
 *     "sessionId"?, "error"?, "finishedAt" }
 *       该次运行结算（成功/失败）；sessionId 为本次新建的真实 agent 会话
 *       （onTaskFailed 的调度错误路径可能缺省）
 *   { "type": "inbox_changed", "reason", "itemId"?, "counts",
 *     "itemType"?, "sourceName"? }
 *       Inbox 计数变更（upsert/resolve/read/archive/expire/snooze，100ms 节流）；
 *       正文仍走 list_inbox 拉取，itemType/sourceName 只用于提示音偏好
 *   { "type": "pi_restarted" }
 *       换代广播（每次 main() 启动发一条）：dev bun --watch 热重启与崩溃重启
 *       共用（进程句柄没换，宿主 close 事件都看不到）。旧实例的 running 表随
 *       模块状态清零，在跑轮次没有 agent_end 收尾，前端收到即对所有「自认为
 *       在跑」的线程拉快照对账归位（快照权威）；冷启动无在跑轮次，无害 no-op
 *
 * 物理布局（本文件只保留分发装配；领域逻辑各归其位）：
 *   prompt-pipeline.ts  prompt 入口/单 turn 生命周期/steer/abort（dispatchPrompt 等）
 *   payloads.ts         各域清单应答载荷构建器 + 变更后热重载编排
 *   mgmt-queue.ts       管理命令串行队列原语（enqueueMgmt）
 *   exit.ts             进程退出状态机（stdinClosed/pendingOps/maybeExit）
 *   handlers/           13 个命令域的 handler 注册表（104 个命令按域分组）
 */
import { logErr } from "../log";
import { resolveHostResult } from "../storage/hostdb";
import { observeBgTaskExit } from "../tools/bg-tasks";
import { beginOp, endOp } from "./exit";
import { enqueueMgmt } from "./mgmt-queue";
import { nextFallbackSeq } from "./command";
import { classifyAgentError, toWireError } from "../agent/agent-errors";
import { send, sendErrorChunk } from "./stream";
import { dispatchPrompt } from "./prompt-pipeline";
import { markStdinClosed } from "./exit";

// 既有公共 API 保持原位（automation/runner 与测试经此导入）
export {
  dispatchPrompt,
  mgmtResolveSession,
  type PromptTurnOutcome,
} from "./prompt-pipeline";
export { markStdinClosed } from "./exit";

import { handlers as lifecycleHandlers } from "./handlers/lifecycle";
import { handlers as queueHandlers } from "./handlers/queue";
import { handlers as sessionHandlers } from "./handlers/sessions";
import { handlers as modelHandlers } from "./handlers/models";
import { handlers as preferenceHandlers } from "./handlers/preferences";
import { handlers as subagentHandlers } from "./handlers/subagents";
import { handlers as automationHandlers } from "./handlers/automations";
import { handlers as pluginHandlers } from "./handlers/plugins";
import { handlers as skillHandlers } from "./handlers/skills";
import { handlers as commandHandlers } from "./handlers/commands";
import { handlers as designMdHandlers } from "./handlers/design-md";
import { handlers as mcpHandlers } from "./handlers/mcp";
import { handlers as providerHandlers } from "./handlers/providers";
import { handlers as interactiveHandlers } from "./handlers/interactive";
import { handlers as inboxHandlers } from "./handlers/inbox";
import { handlers as gitHandlers } from "./handlers/git";
import { handlers as checkpointHandlers } from "./handlers/checkpoint";
import { handlers as turnShotHandlers } from "./handlers/turn-shot";
import { handlers as optimizeHandlers } from "./handlers/optimize";
import { handlers as commitMessageHandlers } from "./handlers/commit-message";
import { handlers as capabilitiesHandlers } from "./handlers/capabilities";
import { handlers as sshHandlers } from "./handlers/ssh";
import { handlers as remoteFsHandlers } from "./handlers/remote-fs";
import { handlers as configSyncHandlers } from "./handlers/config-sync";
import { handlers as voiceHandlers } from "./handlers/voice";
import { handlers as teamHandlers } from "./handlers/teams";
import type { CommandHandler } from "./command";

/** 启动初始化闸门：模型目录就绪（自定义提供商注册/覆盖合并）之前到达的命令先缓冲，
 *  避免启动恢复的 set_model 抢在目录就绪前被 "model not found" 拒绝而回落默认模型。
 *  host_result 不经闸门（host_query 的挂起结算必须即时）。gate 由 index.ts 注入且
 *  内部已 catch（不会 reject）。 */
let initGate: Promise<void> = Promise.resolve();

export function setInitGate(gate: Promise<void>): void {
  initGate = gate;
}

/** 当前初始化闸门（index.ts 注入的 deferred/promise）：供需要等目录就绪的
 *  非命令路径复用（如 ACP initialize 的模型下拉构建）。 */
export function getInitGate(): Promise<void> {
  return initGate;
}

/** 命令注册表：全部非 prompt 命令按域登记（见 handlers/ 各域模块） */
const registry: Record<string, CommandHandler> = {
  ...lifecycleHandlers,
  ...queueHandlers,
  ...optimizeHandlers,
  ...commitMessageHandlers,
  ...sessionHandlers,
  ...modelHandlers,
  ...preferenceHandlers,
  ...subagentHandlers,
  ...automationHandlers,
  ...pluginHandlers,
  ...skillHandlers,
  ...commandHandlers,
  ...designMdHandlers,
  ...mcpHandlers,
  ...providerHandlers,
  ...interactiveHandlers,
  ...inboxHandlers,
  ...gitHandlers,
  ...checkpointHandlers,
  ...turnShotHandlers,
  ...capabilitiesHandlers,
  ...sshHandlers,
  ...remoteFsHandlers,
  ...configSyncHandlers,
  ...voiceHandlers,
  ...teamHandlers,
};

export async function dispatch(reqId: string, msg: Record<string, unknown>) {
  const handler = registry[String(msg.type ?? "")];
  if (!handler) {
    logErr("unknown message type:", String(msg.type));
    send({
      id: reqId,
      type: "error",
      errorText: `unknown message type: ${String(msg.type)}`,
      error: { code: "UNKNOWN_MESSAGE_TYPE", source: "runtime", retryable: false },
    });
    return;
  }
  await handler(reqId, msg);
}

/** 管理命令占用串行队列的告警阈值：超过即留痕（发现用，不拦截） */
const MGMT_QUEUE_SLOW_WARN_MS = 2_000;

/** 当前占用管理队列的命令类型：等待看门狗据此直接指出悬挂者 */
let activeMgmtType: string | null = null;

/**
 * 只读命令：可能扫描大转录/轨迹、stat 网络目录，慢读不应该把凭据写入等管理
 * 命令一起堵死。读与 transcript append / trace 写入并发安全（撕裂尾行忽略）。
 */
const READ_ONLY_COMMANDS = new Set([
  "thread_snapshot",
  "thread_checkpoint_meta",
  "get_history",
  "list_sessions",
  "list_pending",
  "context_info",
  "trace_query",
  "trace_live_query",
  "get_project_dirs",
  "get_queue_state",
  // 团队快照：只读（实时状态对账可能做轻量 patch，但不读大转录/不扫网络盘）；
  // 面板轮询走这里，进串行队列会把其它管理命令拖慢
  "team_snapshot",
]);

export function handleLine(raw: string) {
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(raw);
  } catch {
    logErr("unparseable line:", String(raw).slice(0, 200));
    return;
  }

  // 宿主对 host_query 的响应：交给 hostdb 的挂起表结算，不走命令分发
  if (resolveHostResult(msg)) return;

  // 宿主后台任务退出通知（无 id 自发帧）：台账回写 + 广播新快照，不占管理
  // 队列也不等初始化闸门——它只改旁路状态，等闸门会让 UI 拖到启动完成才更新。
  // 宿主不等待应答，这里不能走 dispatch（否则会回一条没人认领的 error）。
  if (msg.type === "bg_task_exit") {
    const threadId = typeof msg.threadId === "string" ? msg.threadId : "";
    const taskId = Number(msg.taskId);
    if (threadId && Number.isFinite(taskId) && taskId > 0) {
      try {
        observeBgTaskExit(threadId, {
          taskId: Math.trunc(taskId),
          exitCode: typeof msg.exitCode === "number" ? msg.exitCode : null,
          stopped: msg.stopped === true,
          ...(typeof msg.command === "string" ? { command: msg.command } : {}),
          ...(msg.source === "explicit" || msg.source === "timeout"
            ? { source: msg.source }
            : {}),
          ...(typeof msg.startedAt === "number" ? { startedAt: msg.startedAt } : {}),
        });
      } catch (err) {
        // 台账是旁路：解析失败只留痕，不能反过来打断 stdin 循环
        logErr("bg_task_exit: observe failed:", err);
      }
    }
    return;
  }

  const reqId = typeof msg.id === "string" ? msg.id : `req-${nextFallbackSeq()}`;
  const run = async () => {
    try {
      // 启动恢复命令等目录就绪再分发（set_model 否则会因目录未就绪被拒）
      await initGate;
      const t0 = Date.now();
      try {
        await dispatch(reqId, msg);
      } finally {
        // 慢命令自报：在串行队列里 await 超过阈值就留痕——生产日志里能直接抓到
        // 下一个"全应用假死"的候选（用户在等，别的命令在排队）。慢命令的正确
        // 形态见 pi-protocol/timeouts 与 optimize_prompt / 授权两处范式（派活 或
        // 受理+自发帧），本阈值只负责发现，不负责拦。
        const heldMs = Date.now() - t0;
        if (heldMs >= MGMT_QUEUE_SLOW_WARN_MS) {
          logErr(
            `[mgmt] ${String(msg.type ?? "?")} 占用串行队列 ${heldMs}ms（长任务请派活或改两段式）`,
          );
        }
      }
    } catch (err) {
      const errorText = err instanceof Error ? err.message : String(err);
      // 编译产物里 Bun 的错误渲染以代码帧开头、多行输出；日志按行落盘时整条曾只剩
      // 一帧、真正文案丢失（"handleLine failed: 177140 | headers," 这类）。先把
      // message 单行落盘保证可见，再落栈。
      logErr("handleLine failed:", errorText);
      if (err instanceof Error && err.stack) logErr(err.stack);
      // 管理命令出路的错与供应商话术无关：含糊串按运行时归因（§8）
      send({
        id: reqId,
        type: "error",
        errorText,
        error: toWireError(classifyAgentError(err, { opaqueFallback: "runtime" })),
      });
    } finally {
      endOp();
    }
  };
  beginOp();
  if (msg.type === "prompt") {
    // prompt 主体是长任务，不占队列；但会话准备（建会话/读凭据）作为队列任务执行，
    // 与 set_credential / new_session 等保持严格先后
    void (async () => {
      try {
        await dispatchPrompt(reqId, msg);
      } catch (err) {
        // dispatchPrompt 的意外 reject（provider 流内错误在 stream.ts 出口已归因，
        // 走到这里的多是本地准备路径的抛错）
        const errorText = err instanceof Error ? err.message : String(err);
        sendErrorChunk(reqId, errorText, toWireError(classifyAgentError(err, { opaqueFallback: "runtime" })));
      } finally {
        endOp();
      }
    })();
  } else if (msg.type === "abort") {
    // 本地工具宿主（ACP 模式）：abort 同时收掉该线程在飞的前台工具——桌面端
    // 由宿主 piAbort 做（否则用户点停止，bash 继续跑满超时）；本地模式下宿主
    // 就是本进程。host 模式未装 local-host，inFlight 恒空，天然 no-op。
    const abortThreadId = typeof msg.threadId === "string" && msg.threadId ? msg.threadId : null;
    void import("../local-host")
      .then((m) => m.cancelToolsByOwner(abortThreadId))
      .catch(() => {});
    // 急停不进串行管理队列：队列只要被一个悬挂命令占住（如 host RPC 不回），
    // abort 就永远轮不到执行，用户看到的是"点了停止没反应"，而慢命令告警只在
    // 命令跑完时才打印，悬挂时日志里什么都没有。abort 只碰内存里的运行态与
    // 排队项，与 mgmt 命令（凭据/库/会话物化）没有共享写路径。
    void run();
  } else if (msg.type === "automation_run") {
    // 定时任务的一整轮 agent turn 可能跑几分钟，不能占管理串行队列；
    // 与 prompt 同属长任务，但由调度器进程触发、结果单独回帧。
    void run();
  } else if (msg.type === "stop_bg_task") {
    // 快速查看「停止」按钮与 abort 同属急停语义：不进串行管理队列——队列被
    // 悬挂命令占住时，点停止会一直没反应（abort 分支同一理由）。只碰内存
    // 台账与宿主 task_stop（自带 5s 超时），与 mgmt 命令（凭据/库/会话物化）
    // 没有共享写路径，乱序安全。
    void run();
  } else if (msg.type === "stop_subagent") {
    // 面板/Inbox 急停一条子代理委派（detached 后台任务的常规停止入口）：
    // stop_bg_task 同款急停理由——用户 Stop 不再杀 detached 委派后，这里是
    // 唯一的停止通道，被悬挂命令堵住等于任务停不下来。只改内存 record +
    // abort，结算/审批清理/投递跳过都走既有 settle 链。
    void run();
  } else if (msg.type === "compact" || msg.type === "inbox_external_sync") {
    // compact 会跑一次 provider 摘要请求，inbox_external_sync 会按条目数批量
    // 写 journal——两者都可能跑几十秒。留在管理队列里会把 list_sessions /
    // thread_snapshot / 设置页请求全部堵到 20s 超时（2026-11-26 实报：
    // 换代理重启后打开会话一直不渲染）。compact 内部用忙位让新 prompt 排队，
    // 完成后补槽；inbox 同步是单线程同步写，乱序安全。
    void run();
  } else if (msg.type === "question_partial") {
    // 用户正在作答：只改内存里的挂起提问与宽限计时，不碰共享写路径。不进管理
    // 队列——慢命令（MCP 握手/授权）把它堵到 60 秒宽限之后，续期就失去意义了。
    void run();
  } else if (READ_ONLY_COMMANDS.has(String(msg.type ?? ""))) {
    // 读路径不进串行管理队列：大转录快照/轨迹查询/网络目录 stat 偶尔会很慢，
    // 但不与凭据写入、会话物化共享写路径。慢读只影响它自己的请求。
    void run();
  } else {
    // 排队等待看门狗：串行队列被悬挂命令占住时，后续命令永远等不到执行。
    // 5s 仍未开跑就留痕，配合慢命令告警一起定位"全应用假死"。
    const enqueuedAt = Date.now();
    let started = false;
    const queueWatchdog = setTimeout(() => {
      if (started) return;
      logErr(
        `[mgmt] ${String(msg.type ?? "?")} 已等待串行队列 ${Date.now() - enqueuedAt}ms 仍未开跑（当前占用：${activeMgmtType ?? "?"}）`,
      );
    }, MGMT_QUEUE_SLOW_WARN_MS);
    queueWatchdog.unref?.();
    enqueueMgmt(async () => {
      started = true;
      clearTimeout(queueWatchdog);
      activeMgmtType = String(msg.type ?? "?");
      try {
        await run();
      } finally {
        activeMgmtType = null;
      }
    });
  }
}
