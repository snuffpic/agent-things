---
name: session-progress
description: 会话进度清单，随当前会话保存事项、完成比例和备注，显示在右侧“进度”卡片和会话行的小圆环里；用户说“进度”“进度清单”，要求记下步骤、查看、整理、更新或清除进度，或问“这个会话还剩什么没做”时使用；todo_write 只管你自己执行当前请求时的步骤
---

# 会话进度

使用用户当前的语言回复，面向用户称“进度”或“进度清单”，提到会话时说“当前会话”或会话标题

进度保存在插件自己的账本里，随会话记录，用户可以在右侧工作台的“进度”卡片里查看和手动调整，会话列表里有进度的会话前会显示一个小圆环，点开圆环或在会话里输入 `/things` 会出现精简的进度卡片，卡片上的“更新进度”由后台模型直接整理清单并写入同一份记录。这套进度与界面里的“任务”功能互不相干，两者不要混用

## 会话标识

- 会话标识由宿主在每次调用时自动提供，所有工具都只作用于当前会话
- 调用工具时不需要、也不能填写会话标识；即使填了也会被忽略
- 如果工具返回“缺少会话标识”，说明本次调用没有带上宿主信息，如实告知用户并停止，不要猜测或自造标识
- 可选参数 `project_path` 填当前工作区的绝对路径，只用于按工程归类；不确定时省略

## 工具

| 工具 | 用途 |
| --- | --- |
| `get_session_progress` | 读取当前会话的记录、事项清单、完成比例与版本 |
| `update_session_tasks` | 首次建立清单，或提交事项的新增与变化，完成比例由程序计算 |
| `update_session_progress` | 保存用户明确指定的百分比与备注 |
| `clear_session_progress` | 清除当前会话的全部进度、事项、备注与进展记录 |
| `list_all_session_statuses` | 按工程、最近 25 条或全局汇总查看各会话的进度 |

`list_all_session_statuses` 的 `scope` 取 `current_project`、`recent_25` 或 `all_projects`；它只读，不需要版本号

## 获取进度

用户在对话里说“看看进度”“整理一下进度”“更新进度”等明确请求时（点卡片上的“更新进度”由系统直接处理，不会走到你这里），授权范围包含查询、首次整理、保存和回读确认

用户输入 `/things` 后面跟一句话（如“/things 更新一下最新进度”）时，这句话会连同本技能发给你，进度卡片同时显示在这条消息下面；按这句话的要求处理，写入后卡片会自动刷新，回复里简要说明改了什么即可

1. 调用 `get_session_progress`
2. 有记录时，报告事项总数、完成数、比例、剩余事项与更新时间；用户要求更新时，结合已有清单和之后的对话提交变化
3. 暂无记录，或返回 `cleared: true` 时，依据当前会话里用户的要求与你已给出的结论，整理完整目标下的已完成与剩余事项，用 `update_session_tasks` 首次建立
4. 写入后再次调用 `get_session_progress`，确认事项、百分比与版本，再向用户报告

上下文里已有的信息优先复用；能看到的历史不足时，说明覆盖范围，历史中已报告完成的事项注明依据

## 写入事项

`update_session_tasks` 的参数规则如下

- 首次创建用 `expected_revision: 0`；已有记录，或返回 `cleared: true` 时，用刚读到的 `revision`
- 新事项 `knownTaskId` 填 `null`；已有事项填它的 `id`
- `title` 写完整名称
- 每项的 `summary` 概括动作和对象，最多 20 个字符，中文、英文、数字、标点都计数
- 顶层 `summary` 写当前目标和剩余事项，与每项的短总结分开
- `status` 取 `todo`、`in_progress`、`blocked`、`needs_verification`、`done`
- `tasks` 只提交新增和有变化的事项，其余事项由服务保留，包括已完成项
- `removedTaskIds` 填明确取消、被替代或移出目标的事项；首次创建通常为 `[]`

版本冲突时先重新读取最新清单，核对变化再提交；用户可能刚在“进度”卡片里改过。`summary` 超长时按错误里指出的位置缩短后重试；遇到读取或服务错误，报告具体故障，保留上一次成功的结果

首次创建示例

```json
{
  "expected_revision": 0,
  "summary": "功能实现完成，剩余用户验收",
  "tasks": [
    {"knownTaskId": null, "title": "实现导出功能", "summary": "实现导出功能", "status": "done"},
    {"knownTaskId": null, "title": "完成用户验收", "summary": "用户验收", "status": "todo"}
  ],
  "removedTaskIds": []
}
```

## 手动记录

用户明确给出百分比或备忘时，用 `update_session_progress`，`state` 取 `unstarted`、`unfinished` 或 `completed`。全部完成且当前交付内容有明确推送成功依据时，才可写入 `pushed` 和 `progress: 100`，工具会复核会话工作区是否配置 Git 远端。由事项清单计算比例的场景继续使用 `update_session_tasks`。

## 清除进度

用户明确要求“清除进度”“清空这个会话的记录”时才执行

1. 调用 `get_session_progress` 取得最新 `revision`；暂无记录或返回 `cleared: true` 时，直接告知当前没有进度
2. 调用 `clear_session_progress`，传入 `expected_revision`；这会立即清除全部进度、事项、备注与进展记录，无法撤销
3. 确认返回 `cleared: true`、`tasks: []`、`progress: null`，再读取一次确认，简短告知已清除

之后重新建立记录时，用清除返回的 `revision` 作为 `expected_revision`

## 结果播报

写入并回读成功后，简短报告“已更新为 X%，完成 A/B 项，剩余 C 项”，列出关键的遗留事项，按需注明依据与历史覆盖范围
