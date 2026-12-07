# 工作流设计

## 目标

把客户工单转换成可检查的处理记录：先判断问题，再按需读取组织账户、查找知识文档，生成参考答复；对信息不足或高风险请求保留人工决定权。页面展示状态、引用来源与执行步骤，便于解释每个结果从哪里来。

## 状态与节点

`app.py` 使用 LangGraph `StateGraph`。状态包含工单、类别、优先级、处理路径、账户信息、知识来源、草稿、最终答复、审批结果和事件列表。事件列表使用追加式 reducer，供前端展示执行记录。

| 节点 | 作用 |
| --- | --- |
| `classify` | 根据工单主题和正文确定类别、优先级与处理路径。 |
| `lookup` | 仅在需要时读取合成组织数据中的套餐、席位和邀请数。 |
| `retrieve` | 按类别及关键词匹配 `data/knowledge_base/` 中的文档。 |
| `draft` | 生成参考草稿；可选模型调用失败时使用本地规则草稿。 |
| `review` | 用 `interrupt()` 暂停，等待人员批准、编辑或驳回。 |
| `finalize` | 保存最终答复与完成事件；不会对外发送。 |

路由由 `classify` 之后的条件边与 `draft` 之后的条件边决定。`auto` 直接完成；`needs_lookup`、`human_review` 和 `escalate` 都先经过人工节点。账户查询只在待核查路径或“权限与席位”类别执行。

| 路径 | 典型场景 | 人工节点 |
| --- | --- | --- |
| 自动答复 `auto` | 有明确产品规则的常见咨询。 | 不进入 |
| 待核查 `needs_lookup` | 交易、同步或行为记录不足以确认结论。 | 进入 |
| 人工审批 `human_review` | 退款、发票、身份验证或个人数据处理。 | 进入 |
| 紧急升级 `escalate` | 多人故障或疑似安全事件。 | 进入 |

这些路径表示处理建议，不代表系统已完成退款、修复、删除或安全调查。

## 检查点和恢复

工作流以运行 ID 作为 LangGraph `thread_id`，通过 `SqliteSaver` 将检查点写入仓库目录下的 `checkpoints.sqlite`。前端在浏览器 `localStorage` 中记住每张工单最近一次运行的 ID；刷新页面后再通过 `GET /api/runs/{run_id}` 读取状态。

在人工节点暂停后，审批接口调用 `Command(resume=...)` 恢复同一个运行。服务重启后，SQLite 检查点仍在，因而可以继续审批。点击“重新运行”会创建新的运行 ID，不覆盖原有检查点。

## HTTP 接口

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/meta` | 模式、工单数和知识文档数。 |
| `GET /api/tickets` | 工单列表，附组织名称。 |
| `GET /api/knowledge` | 知识库文档。 |
| `POST /api/runs` | 传入 `ticket_id`，创建并运行一张工单。 |
| `GET /api/runs/{run_id}` | 读取运行状态、答复和事件。 |
| `POST /api/runs/{run_id}/review` | 传入 `decision`（`approve` 或 `reject`）及 `text`，恢复人工节点。 |

## 数据来源和限制

- `tickets.jsonl`、`organizations.json` 和知识库 Markdown 都是虚构、可复现的本地数据。
- 分类和知识匹配采用关键词与类别规则，不是语义检索；默认答复也是规则模板。
- 设置 `OPENAI_API_KEY` 后可调用 OpenAI 兼容 Chat Completions 接口起草答复，但模型不决定路由。调用异常会回退到规则草稿。
- 没有用户认证、真实客户数据源和真实发送渠道；任何答复都只保存在本地运行状态。
