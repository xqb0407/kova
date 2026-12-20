/** teams 模块测试缝收敛出口（测试只 import 这一个文件）。 */
import { resetTeamsForTest } from "./store";

/** control 层测试复位：清操作登记等内存态由 session-control 的 reset 负责，
 *  团队资产在临时目录（PI_TEAMS_DIR），这里仅清锁队列。 */
export function resetTeamForTest(): void {
  resetTeamsForTest();
}
