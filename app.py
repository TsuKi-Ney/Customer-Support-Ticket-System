"""Standalone LangGraph support workbench. Run: uvicorn app:app --reload"""

from __future__ import annotations

import json
import os
import sqlite3
import urllib.request
from pathlib import Path
from typing import Annotated, Literal, TypedDict
from uuid import uuid4
import operator

from fastapi import FastAPI, HTTPException
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from langgraph.checkpoint.sqlite import SqliteSaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, interrupt

BASE = Path(__file__).resolve().parent
DATA = BASE / "data"
TICKETS = [json.loads(line) for line in (DATA / "tickets.jsonl").read_text(encoding="utf-8").splitlines()]
TICKET_BY_ID = {ticket["ticket_id"]: ticket for ticket in TICKETS}
ORGS = {org["org_id"]: org for org in json.loads((DATA / "organizations.json").read_text(encoding="utf-8"))}
DOCS = {}
for path in sorted((DATA / "knowledge_base").glob("*.md")):
    DOCS[path.stem] = {"id": path.stem, "title": path.read_text(encoding="utf-8").splitlines()[0][2:], "content": path.read_text(encoding="utf-8").split("\n\n", 2)[-1].strip()}


class AgentState(TypedDict, total=False):
    ticket: dict
    category: str
    priority: str
    route: str
    account: dict
    sources: list[dict]
    draft: str
    final: str
    approved: bool
    events: Annotated[list[dict], operator.add]


def classify(state: AgentState) -> dict:
    ticket = state["ticket"]
    text = ticket["subject"] + " " + ticket["message"]
    if any(x in text for x in ("审计日志里", "疑似外部账号", "入侵")):
        category, route, priority = "安全", "escalate", "高"
    elif any(x in text for x in ("502", "多人同时打不开", "移动网络也一样")):
        category, route, priority = "故障", "escalate", "高"
    elif any(x in text for x in ("删除离职员工", "个人数据")):
        category, route, priority = "数据与隐私", "human_review", "高"
    elif any(x in text for x in ("双重验证", "恢复码")):
        category, route, priority = "登录", "human_review", "高"
    elif any(x in text for x in ("退款", "发票抬头", "重新发一张")):
        category, route, priority = "账单", "human_review", "中"
    elif any(x in text for x in ("账单", "扣费", "付款", "续费", "订阅", "信用卡")):
        category, route, priority = "账单", "needs_lookup", "中"
    elif any(x in text for x in ("同步后", "同步失败", "负责人变空")):
        category, route, priority = "集成与 API", "needs_lookup", "高"
    elif "预览是一片空白" in text:
        category, route, priority = "故障", "needs_lookup", "中"
    elif any(x in text for x in ("截止时间", "时区")):
        category, route, priority = "其他", "needs_lookup", "中"
    elif any(x in text for x in ("Webhook", "429", "Slack", "接口", "密钥", "CRM")):
        category, route, priority = "集成与 API", "auto", "中"
    elif "访客" in text and "导出" in text:
        category, route, priority = "权限与席位", "auto", "低"
    elif any(x in text for x in ("导出", "CSV", "审计日志")):
        category, route, priority = "导出", "auto", "中"
    elif any(x in text for x in ("通知", "推送", "摘要", "提醒")):
        category, route, priority = "通知", "auto", "低"
    elif any(x in text for x in ("SSO", "登录", "域名")):
        category, route, priority = "登录", "auto", "中"
    elif any(x in text for x in ("邀请", "席位", "访客", "权限")):
        category, route, priority = "权限与席位", "auto", "低"
    else:
        category, route, priority = "其他", "needs_lookup", "中"
    return {"category": category, "route": route, "priority": priority,
            "events": [{"step": "classify", "title": "意图识别", "detail": f"{category} · {priority}优先级 · {route}"}]}


def lookup_account(state: AgentState) -> dict:
    org = ORGS[state["ticket"]["org_id"]]
    return {"account": org, "events": [{"step": "lookup", "title": "账户查询", "detail": f"读取 {org['name']} 的套餐和席位；未伪造交易或同步日志"}]}


def choose_lookup(state: AgentState) -> Literal["lookup", "retrieve"]:
    return "lookup" if state["route"] == "needs_lookup" or state["category"] == "权限与席位" else "retrieve"


def retrieve(state: AgentState) -> dict:
    text = state["ticket"]["subject"] + " " + state["ticket"]["message"]
    category = state["category"]
    candidates = {
        "登录": ["KB-02" if "双重" in text or "恢复码" in text else "KB-01"],
        "权限与席位": ["KB-03"],
        "账单": ["KB-04"], "通知": ["KB-05"],
        "导出": ["KB-06"],
        "集成与 API": ["KB-08" if any(x in text for x in ("Slack", "同步", "CRM")) else "KB-07"],
        "故障": ["KB-09"], "安全": ["KB-09"],
    }.get(category, [])
    sources = [DOCS[doc_id] for doc_id in candidates]
    detail = "、".join(candidates) if candidates else "知识库未找到可直接回答的规则"
    return {"sources": sources, "events": [{"step": "retrieve", "title": "知识检索", "detail": detail}]}


def _model_draft(state: AgentState) -> str | None:
    key = os.getenv("OPENAI_API_KEY")
    if not key:
        return None
    endpoint = os.getenv("OPENAI_BASE_URL", "https://api.openai.com/v1").rstrip("/") + "/chat/completions"
    source_text = "\n".join(f"[{d['id']}] {d['content']}" for d in state.get("sources", [])) or "无匹配文档"
    prompt = ("你是项目协作软件客服。只根据给定知识和账户信息起草中文答复。"
              "不得声称已经查询不存在的交易或日志，不得承诺退款、修复或安全结论。"
              "如果资料不足，明确说明需核查什么。答复不超过160字，并在使用文档时标注[KB-xx]。\n"
              f"用户问题：{state['ticket']['message']}\n处理路线：{state['route']}\n"
              f"账户：{json.dumps(state.get('account', {}), ensure_ascii=False)}\n知识：{source_text}")
    payload = json.dumps({"model": os.getenv("OPENAI_MODEL", "gpt-4o-mini"), "temperature": 0.2,
                          "messages": [{"role": "user", "content": prompt}]}).encode("utf-8")
    try:
        req = urllib.request.Request(endpoint, data=payload, headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=12) as response:
            return json.load(response)["choices"][0]["message"]["content"].strip()
    except Exception:
        return None


def relevant_rule(doc: dict, ticket: dict) -> str:
    text = ticket["subject"] + " " + ticket["message"]
    needles = {
        "KB-03": "项目访客" if "访客" in text else "待接受邀请",
        "KB-05": "摘要邮件" if "摘要" in text or "汇总" in text else "提醒推送",
        "KB-06": "审计日志" if "审计" in text else "CSV 导出上限",
        "KB-07": "API 返回 429" if "429" in text else "失败投递" if "重试" in text else "密钥更新",
        "KB-08": "Slack" if "Slack" in text else "字段删除",
    }
    sentences = [item.strip() for item in doc["content"].split("。") if item.strip()]
    needle = needles.get(doc["id"])
    return next((item for item in sentences if needle and needle in item), sentences[0])


def draft_answer(state: AgentState) -> dict:
    sources = state.get("sources", [])
    route = state["route"]
    ticket = state["ticket"]
    account = state.get("account")
    model_text = _model_draft(state)
    if model_text:
        draft = model_text
        mode = "模型生成"
    elif route == "escalate":
        draft = "已记录您反馈的问题及发生时间。此情况需要技术或安全支持立即核查；请保留请求 ID、错误页面及相关日志，我们会在核实后更新处理进展。"
        mode = "规则生成"
    elif route == "human_review":
        draft = "已收到您的申请。由于涉及账户安全、退款、发票或数据处理，需要专员先核实身份与适用规则，再给出正式处理结果。请勿在此发送密码或验证码。"
        mode = "规则生成"
    elif route == "needs_lookup":
        draft = f"已收到关于“{ticket['subject']}”的问题。现有资料不足以确认具体原因或交易状态，需要进一步核查对应账户记录、任务日志或产品行为；核实前不会给出确定结论。"
        mode = "规则生成"
    else:
        doc = sources[0] if sources else None
        if account and "席位" in ticket["message"]:
            draft = f"查询到{account['name']}购买 {account['purchased_seats']} 个席位，目前 {account['active_seats']} 个活跃席位、{account['pending_invites']} 个待接受邀请。待接受邀请会预占席位，管理员可撤销过期邀请后重试。[KB-03]"
        elif doc:
            draft = f"根据《{doc['title']}》，{relevant_rule(doc, ticket)}。请先按该规则核查；若情况仍未解决，请提供发生时间和相关任务编号。[{doc['id']}]"
        else:
            draft = "现有知识库没有足够依据直接答复，建议转交专员核查。"
        mode = "规则生成"
    return {"draft": draft, "events": [{"step": "draft", "title": "生成答复草稿", "detail": mode}]}


def next_after_draft(state: AgentState) -> Literal["review", "finalize"]:
    return "finalize" if state["route"] == "auto" else "review"


def review(state: AgentState) -> dict:
    decision = interrupt({"ticket_id": state["ticket"]["ticket_id"], "route": state["route"], "draft": state["draft"]})
    approved = decision.get("decision") == "approve"
    final = decision.get("text", "").strip() if approved else "人工已驳回草稿，工单保持待处理。"
    return {"approved": approved, "final": final,
            "events": [{"step": "review", "title": "人工审批", "detail": "已批准并编辑" if approved else "已驳回草稿"}]}


def finalize(state: AgentState) -> dict:
    final = state.get("final") or state["draft"]
    return {"final": final, "events": [{"step": "finalize", "title": "流程完成", "detail": "答复已生成；不会自动发送消息"}]}


builder = StateGraph(AgentState)
for name, fn in [("classify", classify), ("lookup", lookup_account), ("retrieve", retrieve), ("draft", draft_answer), ("review", review), ("finalize", finalize)]:
    builder.add_node(name, fn)
builder.add_edge(START, "classify")
builder.add_conditional_edges("classify", choose_lookup)
builder.add_edge("lookup", "retrieve")
builder.add_edge("retrieve", "draft")
builder.add_conditional_edges("draft", next_after_draft)
builder.add_edge("review", "finalize")
builder.add_edge("finalize", END)

DB = sqlite3.connect(BASE / "checkpoints.sqlite", check_same_thread=False)
GRAPH = builder.compile(checkpointer=SqliteSaver(DB))
app = FastAPI(title="澄序客服工作台")
app.mount("/static", StaticFiles(directory=BASE / "static"), name="static")


class StartRequest(BaseModel):
    ticket_id: str


class ReviewRequest(BaseModel):
    decision: Literal["approve", "reject"]
    text: str = Field(default="", max_length=3000)


def snapshot(run_id: str) -> dict:
    state = GRAPH.get_state({"configurable": {"thread_id": run_id}})
    if not state.values:
        raise HTTPException(404, "运行记录不存在")
    values = dict(state.values)
    return {"run_id": run_id, "status": "waiting_review" if state.next else "complete", "next": list(state.next), **values}


@app.get("/")
def index():
    return FileResponse(BASE / "static" / "index.html")


@app.get("/api/meta")
def meta():
    return {"mode": "模型模式" if os.getenv("OPENAI_API_KEY") else "规则模式", "ticket_count": len(TICKETS), "knowledge_count": len(DOCS)}


@app.get("/api/tickets")
def tickets():
    return [{**t, "org_name": ORGS[t["org_id"]]["name"]} for t in TICKETS]


@app.get("/api/knowledge")
def knowledge():
    return list(DOCS.values())


@app.post("/api/runs")
def start_run(payload: StartRequest):
    ticket = TICKET_BY_ID.get(payload.ticket_id)
    if not ticket:
        raise HTTPException(404, "工单不存在")
    run_id = str(uuid4())
    GRAPH.invoke({"ticket": ticket, "events": []}, {"configurable": {"thread_id": run_id}})
    return snapshot(run_id)


@app.get("/api/runs/{run_id}")
def get_run(run_id: str):
    return snapshot(run_id)


@app.post("/api/runs/{run_id}/review")
def review_run(run_id: str, payload: ReviewRequest):
    current = snapshot(run_id)
    if current["status"] != "waiting_review" or "review" not in current["next"]:
        raise HTTPException(409, "当前流程不在审批节点")
    if payload.decision == "approve" and not payload.text.strip():
        raise HTTPException(422, "批准时答复不能为空")
    GRAPH.invoke(Command(resume={"decision": payload.decision, "text": payload.text}),
                 {"configurable": {"thread_id": run_id}})
    return snapshot(run_id)
