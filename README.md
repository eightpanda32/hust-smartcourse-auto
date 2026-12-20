# HUST SmartCourse 自动学习助手（v1.4.0）

## 注意：本插件完全使用DeepseekAI生成。

一个面向[华中科技大学智慧课程平台](https://smartcourse.hust.edu.cn/mooc-smartcourse/mycourse/)学习页的 Tampermonkey 用户脚本（`@match` 仅限该平台的 `/mooc-smartcourse/mycourse/*`）。默认自动完成 **播放视频 → AI 作答客观题与填空题 → 平台原生提交并确认 → 进入下一节**；也可以打开可选的 **秒刷模式**。

## 功能

- **自动刷课**：处理当前章节的未完成任务，全部完成后自动进入下一节。
- **不重复已完成任务**：已完成的视频不再播放或秒刷；没有习题或习题已完成的章节不调用 AI、不提交。完全没有任务点的章节会记录日志后尝试进入下一节。
- **AI 客观题作答**：支持单选、多选、判断题，使用你自己配置的 Chat Completions 接口；校验题号、选项和格式，只点击平台原生选项、提交按钮和确认框。
- **AI 填空题作答**：识别题干中的空位数量与顺序，使用 UEditor 原生接口逐空填写并同步提交文本框，回读确认后再提交。简答题、论述题等暂不支持，遇到时会停止作答。
- **AI 联网搜索（默认开启）**：通过 DeepSeek 官方 Chat Completions 的 `deepseek_web_search` 工具，在作答时按需检索核验教材表述、时政等知识。仅支持官方接口 `https://api.deepseek.com/chat/completions` 和模型 `deepseek-flash`；是否实际联网、检索结果及工具计费由模型与官方服务决定。
- **正常保护**：AI 请求失败、答题超时、提交结果异常或平台要求重做时暂停，不会盲目重答或重复提交。
- **自动续跑与诊断**：刷新后可继续；右下角面板支持暂停、查看折叠的运行记录、下载或清空脱敏日志。
- **秒刷模式（默认关闭）**：通过播放器的进度上报和结束回调尝试直接完成任务。秒刷只针对视频，不绕过答题。

## 安装

1. 在 Chrome / Edge 安装 [Tampermonkey](https://www.tampermonkey.net/)。
2. 新建脚本并粘贴 [src/hust-smartcourse-auto.user.js](src/hust-smartcourse-auto.user.js) 的完整内容，或在 Tampermonkey 中打开[原始安装地址](https://raw.githubusercontent.com/eightpanda32/hust-smartcourse-auto/main/src/hust-smartcourse-auto.user.js)。
3. 登录智慧课程平台，进入目标课程的学习页，确认右下角出现 **HUST SmartCourse 自动学习助手 v1.4.0**。
4. 在面板中填写 API Key（默认接口为 `https://api.deepseek.com/chat/completions`，模型为 `deepseek-flash`，联网搜索默认开启），保存后即可使用。也可使用其它兼容 Chat Completions 的 HTTPS 接口；自定义接口需要油猴跨域授权，不支持本插件的联网搜索。

API Key 只保存在本机 Tampermonkey 存储中，不会写入日志或提交到仓库。AI 请求会把题干和选项发送给你配置的模型服务；联网搜索产生的查询由 DeepSeek 官方服务处理。

## 使用说明

- **正常模式**：默认使用真实 `<video>` 播放，可在面板调整倍速（1 / 1.25 / 1.5 / 2）和静音。
- **联网搜索**：默认勾选。升级时，已有的 DeepSeek 官方接口 + `deepseek-chat` 配置会自动迁移到 `deepseek-flash` 并开启搜索；也可取消勾选“联网搜索”并保存，改用其它模型或兼容接口。运行记录的“本次联网检索 N 次，读取 M 次”来自接口返回的实际工具用量；模型觉得不需要时会检索 0 次。
- **秒刷模式**：展开“接口与播放设置”，勾选“秒刷模式（可选，视频不实际播放，不产生学习时长）”，保存后点击“开始自动学习”。取消勾选并保存可恢复真实播放。
- **首次使用建议**：先选一节普通课程观察；不要与其它刷课脚本同时启用；运行中不要刷新或关闭课程页。
- **遇到超时**：在面板下载诊断日志。常见事件有 `TASK_PLAN`（本章任务与跳过原因）、`QUIZ_FILL_START` / `QUIZ_FILLED` / `QUIZ_FILL_ERROR`（答案写入与回读校验）、`FAST_VIDEO_WARMUP` / `FAST_VIDEO_WAITING`（视频加载是否就绪）、`FAST_VIDEO_TRIGGERED`、`FAST_VIDEO_CONFIRMED` 和 `FAST_VIDEO_NOT_READY`。日志可能包含课程文字，请只交给可信的人。

### 秒刷模式限制

- 秒刷**不产生真实学习时长**，实际是否记为完成由平台规则决定；若平台未确认，脚本会暂停而不会当作已完成。
- 新章节视频可能需要较长时间加载；脚本会先静音预加载并最多等待 45 秒，拿到有效时长后才触发，等待期间不伪造完成。
- 若出现 `FAST_VIDEO_UNCONFIRMED`，先到平台核对状态再决定是否继续，不要反复触发。

## 本地测试

```powershell
npm install
npm test
npm run check
```

当前包含 **39 项离线回归测试**，使用 Node.js 内置测试运行器和 jsdom 模拟播放器、任务卡、弹窗、UEditor 与 AI 响应；其中 2 项可选的真实页面快照测试默认跳过，可通过环境变量 `HUST_OFFLINE_WORK_HTML`、`HUST_OFFLINE_FILL_HTML` 提供本地快照运行。离线测试不代表真实平台端到端测试；请勿在仓库中提交账号、API Key、诊断日志或课程私人数据。

## 许可与致谢

本项目以 **MIT License** 发布，详见 [LICENSE](LICENSE) 与 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

- [HUST-Course-Helper](https://github.com/Ozqi/HUST-Course-Helper)：作者 DavLiu，脚本头部声明 `@license MIT`。本项目的秒刷思路参考并改编了它的播放器完成机制，已保留其署名和 MIT 许可全文。
- [ai-quiz-helper](https://github.com/shakl320/ai-quiz-helper)：采用自定义《答题助手（AI Quiz Helper）非商业许可证 1.0》，允许在非商业目的下使用、修改和再分发，但要求保留署名、注明修改并随附许可，禁止未经书面许可的商业使用。本项目仅借鉴其严格校验模型输出、不猜测加密字体等通用思路，**未复制、修改或包含其源代码、素材或运行时依赖**，因此本项目原创部分采用 MIT 许可。

## 免责声明

1. **仅供学习交流**：本工具仅供学习、交流与研究使用，请遵守学校规章制度、学术诚信要求及相关法律法规。
2. **审慎使用**：秒刷可能不产生真实学习时长，可能导致学习记录异常或作废；如果使用本工具违反了学校规定或相关法律法规，后果自负。
3. **不保证结果**：AI 答案可能出错，本项目不保证成绩、学习记录或可用性；因使用或无法使用本工具造成的损失，作者与贡献者不承担责任。
4. **免费开源**：此项目为免费开源工具，按“现状”提供，不保证永久可用性和稳定性，也不保证适用于所有账号、课程或平台版本。

使用本工具即表示您已阅读并同意上述声明。
