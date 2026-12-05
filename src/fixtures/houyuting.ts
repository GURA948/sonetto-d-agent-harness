// Fixed synthetic input from the Round 2 Sonetto acceptance fixture.
export const HOUYUTING = {
  "intent": "把候雨亭的虚构资料整理成一页，附两份来源。",
  "notice": "演练：候雨亭、资料、操作和结果均为虚构。",
  "conversation": {
    "title": "候雨亭资料整理",
    "acknowledgement": "收到。我会先核对两份演练资料，再把结论、来源和待核项整理成一页。",
    "ready": "第 03 版整理好了。两份来源都提到旧站牌旁的临雨等候点，但不能据此确认亭子的原名或启用年份。我把能确认的内容和仍需核实的说法分开了。你可以先看原件；演练清单仍保留第 02 版，换版需要你确认。"
  },
  "work": [
    {
      "phase": "accepted",
      "line": "已收到，准备整理"
    },
    {
      "phase": "working",
      "line": "正在梳理资料",
      "detail": "对照口述摘录与修缮记录，标出相同和冲突的说法。"
    },
    {
      "phase": "checking",
      "line": "正在核对成果",
      "detail": "检查一页摘要、两份来源和原件是否对应同一版。"
    },
    {
      "phase": "waiting_for_decision",
      "line": "第 03 版已就绪，等你确认",
      "detail": "当前演练清单仍指向第 02 版。"
    }
  ],
  "artifact": {
    "title": "候雨亭资料包",
    "displayVersion": "03",
    "fileName": "候雨亭资料包-03.txt",
    "mediaType": "text/plain; charset=utf-8",
    "version": "e10e1d2302f9ae5b2726b07a82b6b653621430ddee79372760e94dbcbb64932c",
    "original": "候雨亭资料包 · 第 03 版\n\n结论\n两份虚构记录都把临雨等候点描述在旧站牌旁。这个共同线索适合写进对照摘要；它还不足以确认原名、启用年份或历史建筑身份。口述中把维修与建成说在同一段，修缮摘录只记录了当期检查，因此不能从记录的年份反推建成年份。\n\n来源\n1. 《候雨亭旧址口述摘录》（虚构）：沿旧站牌走到排水沟转角，雨天会在檐下等候。\n2. 《候雨亭修缮记录摘录》（虚构）：清理排水沟，补齐檐口瓦片。\n\n待核\n原名、首次启用年份以及原始登记编号没有得到证实。保留这些空白，后续如找到原始登记再补。\n",
    "sources": [
      {
        "id": "demo-houyuting-source-oral",
        "name": "候雨亭旧址口述摘录.txt",
        "excerpt": "沿旧站牌走到排水沟转角，雨天会在檐下等候。"
      },
      {
        "id": "demo-houyuting-source-repair",
        "name": "候雨亭修缮记录摘录.txt",
        "excerpt": "清理排水沟，补齐檐口瓦片。"
      }
    ]
  },
  "approval": {
    "target": "候雨亭演练清单",
    "currentDisplayVersion": "02",
    "requestedDisplayVersion": "03",
    "expiresAfterSimulatedSeconds": 120,
    "consequence": "把当前演练清单切换到资料包第 03 版。第 02 版保留在演练记录里。本次只替换这一份演练清单。",
    "approveLabel": "确认替换一次",
    "denyLabel": "拒绝"
  },
  "branches": {
    "approved": {
      "decision": "approved",
      "operation": "succeeded",
      "currentDisplayVersion": "03",
      "executionCount": 1,
      "message": "演练：已将候雨亭清单切换到第 03 版。"
    },
    "denied": {
      "decision": "denied",
      "operation": "denied",
      "currentDisplayVersion": "02",
      "executionCount": 0,
      "message": "已拒绝，当前清单仍是第 02 版。"
    },
    "expired": {
      "decision": "expired",
      "operation": "expired",
      "currentDisplayVersion": "02",
      "executionCount": 0,
      "message": "这次确认已过期，当前清单仍是第 02 版。"
    },
    "outdated": {
      "error": "approval_stale",
      "latestDraftDisplayVersion": "04",
      "currentDisplayVersion": "02",
      "executionCount": 0,
      "message": "资料更新到第 04 版。旧的第 03 版确认已失效，请先查看新版。"
    },
    "unknown": {
      "operation": "unknown",
      "message": "连接中断，暂未收到结果。恢复连接后会核对这一次操作。"
    },
    "permissionRevoked": {
      "error": "permission_revoked",
      "executionCount": 0,
      "message": "操作权限已收回，这次替换没有执行。"
    }
  }
} as const;
