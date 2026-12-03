# 交互架构图与源码

- [静态 Mermaid 架构图](../TOOL-LOOP-FINAL-ARCHITECTURE.md#11-最终架构图)：可在支持 Mermaid 的 Markdown 阅读器中查看。
- [交互架构图完整源码](thinkfusion-final-tool-loop.canvas.tsx)：一个独立的 Canvas React 文件，点击执行节点、模式和来源按钮可切换说明。

交互图使用 `cursor/canvas` 宿主 SDK，数据内嵌，无网络请求；不是 ThinkFusion 运行时组件。
该文件随仓库文档保存，后续修改以仓库版本为准，不只保存在个人临时目录。
在具备 Canvas 宿主的编辑器中打开；若宿主只扫描其项目 canvases 目录，将此文件复制到该受管目录即可。
不要为了展示架构图给 ThinkFusion 产品添加 `cursor/canvas` 运行依赖。

图表达的是目标架构：旧模型协议执行链必须删除，无生产 fallback。
源码中的框图和说明不代表 Runtime、授权、CLI 或恢复能力已经完成接线。
执行链原型代码状态与待做项见 [草稿接续说明](../TOOL-LOOP-DRAFT-HANDOFF.md)。
