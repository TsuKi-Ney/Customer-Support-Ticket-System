# 澄序 · 客服工单处理工作台

基于 LangGraph 的客服工单处理工作台。系统会识别客户问题的类型和优先级，按需核对账户信息、匹配知识库并生成参考答复；需要进一步核查或涉及高风险操作时，流程会转交人工审批或升级。处理人员可以查看每一步的判断、引用依据和执行记录，审批后也能从检查点继续处理。

项目默认使用本地规则和合成数据，安装依赖后即可运行，无须 API 密钥。可选接入 OpenAI 兼容接口生成答复草稿；分类、路由和知识匹配目前仍由规则完成。

## 功能

| 页面 | 可以做什么 |
| --- | --- |
| 首页 | 了解工作台用途，从一张工单进入完整处理流程。 |
| 工单列表 | 浏览、搜索和筛选 24 条合成工单；点击每条工单右侧的“处理”进入处理页。 |
| 工单处理 | 运行工作流，查看分类、优先级、账户信息、引用文档、答复和执行记录；需要人工时修改并审批草稿。 |
| 知识库 | 查看工作流使用的 9 篇产品规则文档。 |

工作流按问题选择四种路径：**自动答复、待核查、人工审批、紧急升级**。非自动路径会在人工节点暂停，审批后从 SQLite 检查点继续。系统只生成参考答复，不会向客户发送消息，也不会执行退款、删除数据或修改账户。

## 技术栈

| 层次 | 技术 | 用途 |
| --- | --- | --- |
| 后端与接口 | Python 3.11+、FastAPI、Uvicorn | 提供页面、工单、知识库和工作流 API。 |
| 工作流 | LangGraph `StateGraph` | 组织分类、账户查询、知识匹配、草稿、审批和完成节点。 |
| 人工介入与持久化 | `interrupt()`、`Command(resume=...)`、`SqliteSaver` | 暂停审批，并在服务重启后继续运行。 |
| 前端 | 原生 HTML、CSS、JavaScript | 实现浅蓝色工作台、工单筛选与处理过程可视化。 |
| 数据 | JSONL、JSON、Markdown、SQLite | 保存合成工单、组织、知识文档和本地运行检查点。 |
| 可选模型 | OpenAI 兼容 Chat Completions 接口 | 仅用于生成答复草稿；请求失败时回退到规则草稿。 |

## 本地启动

在仓库根目录运行。Windows PowerShell：

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -m uvicorn app:app --host 127.0.0.1 --port 8000
```

macOS / Linux：

```bash
python3 -m venv .venv
./.venv/bin/python -m pip install -r requirements.txt
./.venv/bin/python -m uvicorn app:app --host 127.0.0.1 --port 8000
```

打开 <http://127.0.0.1:8000>。Windows 也可以在安装依赖后运行 `./start.ps1`。`checkpoints.sqlite` 会在首次运行时自动创建，已被 Git 忽略。

### 可选：启用模型草稿

默认规则模式不需要任何密钥。如需尝试模型生成，可在启动服务前设置环境变量，例如 PowerShell：

```powershell
$env:OPENAI_API_KEY = "你的密钥"
$env:OPENAI_MODEL = "你可访问的模型名称"
# 仅在使用兼容服务时设置：
# $env:OPENAI_BASE_URL = "https://你的服务地址/v1"
```

不要将密钥写入代码或提交到仓库。即使启用模型，分类、路由和知识匹配仍是本地规则；模型只负责起草答复。模型调用失败会回退到规则草稿。

## 处理流程

```text
工单 → 意图识别与优先级 → [按需查询账户] → 匹配知识文档 → 生成草稿
                                                       ├─ 自动答复 → 完成
                                                       └─ 待核查 / 审批 / 升级 → 人工节点暂停 → 审批恢复 → 完成
```

更完整的节点、路由和接口说明见 [工作流设计](docs/WORKFLOW.md)。面试时的操作顺序和可讲解重点见 [演示指南](docs/DEMO_GUIDE.md)。

## 项目结构

```text
app.py                   FastAPI 接口与 LangGraph 工作流
static/                  前端页面、样式和交互
data/tickets.jsonl       24 条合成工单
data/organizations.json  8 个虚构组织及账户字段
data/knowledge_base/     9 篇产品知识文档
docs/                    工作流设计与演示指南
requirements.txt         Python 依赖
start.ps1                Windows 启动脚本
```

## 数据与边界

所有客户、组织与问题均为合成数据。默认模式下不调用外部模型；系统不会真实发送答复，也不会执行任何客户账户操作。当前版本适合展示 LangGraph 的条件路由、人工中断、检查点恢复和可追踪处理记录，并非生产客服系统。接入真实业务前，还需要身份认证、真实账户 API、权限校验、知识检索评测和外部操作的幂等保障。
