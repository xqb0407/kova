/**
 * 转写结果过滤：丢掉静音/噪声被模型脑补出的语气词与幻觉字幕。
 *
 * 常见两类噪声（中英文都有）：
 * - 纯语气词：中文「嗯/嗯嗯/呃…」、英文 "um / uh / hmm…"——用户没说话或
 *   只清嗓子时模型也会给；
 * - Whisper 类模型在静音上的幻觉：中文「谢谢观看」「字幕由…提供」、
 *   英文 "Thanks for watching" "Please subscribe"。
 *
 * 判定是「整段只由语气词组成」才丢弃；只要还有任何实义字词就保留
 * （「嗯，我想问一下…」"um, I think…" 都不会误杀）。
 */

/** 中文语气字：整段每个字都落在这个集合里才算语气段 */
const ZH_FILLER_CHARS = /[嗯啊呃哦唉呀吧呢哈嘿诶哎嘛咯啦喔噢唔额]/;

/** 英文语气词（小写整词匹配；含常见拖长写法与连写变体） */
const EN_FILLER_WORDS = new Set([
  "um",
  "umm",
  "uh",
  "uhh",
  "uhm",
  "uhum",
  "umuh",
  "er",
  "err",
  "ah",
  "ahh",
  "ahem",
  "oh",
  "ooh",
  "mm",
  "mmm",
  "hm",
  "hmm",
  "eh",
  "mhm",
]);

const HALLUCINATION_PATTERNS: readonly RegExp[] = [
  /^[请不要订关注我的]*频道$/u,
  /^字幕(?:由|by).*(?:提供|制作)$/iu,
  /^(?:谢谢|感谢)观看$/u,
  /^(?:thanks?|thankyou)(?:forwatching)?$/iu,
  /^subtitles?(?:by|createdby).*$/iu,
  /^(?:please)?subscrib(?:e|ed).*$/iu,
  /^(?:see|seeing)you(?:in)?(?:the)?next(?:video|time)$/iu,
];

/** 单个英文词是否语气词：查表 + 折叠拖长字母（"uhhh"→"uh"） */
function isEnglishFillerWord(raw: string): boolean {
  const word = raw.replace(/'/g, "").replace(/(.)\1+/gu, "$1");
  return EN_FILLER_WORDS.has(word);
}

/** 整词能否被语气词完全剥空（处理 "uhumuh" 这类连写串联） */
function isEnglishFillerRun(raw: string): boolean {
  let rest = raw.replace(/'/g, "").replace(/(.)\1+/gu, "$1");
  for (let i = 0; i < 12 && rest.length > 0; i += 1) {
    const before = rest;
    for (const filler of EN_FILLER_WORDS) {
      if (rest === filler) return true;
      if (rest.startsWith(filler)) {
        rest = rest.slice(filler.length);
        break;
      }
      if (rest.endsWith(filler)) {
        rest = rest.slice(0, -filler.length);
        break;
      }
    }
    if (rest === before) return false;
  }
  return rest.length === 0;
}

/** 该段文本是否值得写进输入框 */
export function isMeaningfulTranscript(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;

  // 去掉标点/符号/空白后还剩什么（○●… 这类符号也算空）
  const stripped = trimmed.replace(/[\p{P}\p{S}\s]/gu, "");
  if (!stripped) return false;

  // 中文：整段每个字都是语气字（嗯嗯、呃啊…）
  if (!stripped.replace(new RegExp(ZH_FILLER_CHARS.source, "gu"), "")) {
    return false;
  }

  // 英文：按词切分后反复剥离语气词（"um, uh"、"uhumuh" 这类连写也算），
  // 剥到只剩空串 = 整段都是语气词
  const words = stripped.toLowerCase().split(/[^a-z']+/).filter(Boolean);
  if (words.length > 0 && words.every(isEnglishFillerRun)) {
    return false;
  }

  // 同一个字反复：啊啊啊、哦哦哦
  if (/^(.)\1{2,}$/u.test(stripped)) return false;

  if (HALLUCINATION_PATTERNS.some((pattern) => pattern.test(stripped))) {
    return false;
  }
  return true;
}
