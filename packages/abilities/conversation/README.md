# @lloyal-labs/conversation-ability

**The agent your user talks to on a call.**

HDK Ability `lloyal/conversation`: the voice on the other end of a call. It answers what it can from what it knows, hands work it cannot answer to sub-agents, keeps the person company while the work runs, and tells them what came back, with its source, while the full notes go to the call's chat.

| Tool | What it does |
| --- | --- |
| `create_task` | Starts a sub-agent on each task, for the source it names |
| `read_tasks` | Says how each sub-agent is getting on |
| `update_task` | Changes a task under way |
| `delete_task` | Ends a task, keeping what it found or dropping it |

Protocol: `conversation` · Its prompt is two templates: how it carries itself (`personality.eta`) and how it holds a call (`skill.eta`). A harness renders them once, as the header every turn of the call forks from, and may hand in a personality of its own. The tools work on the call's tasks through the `Tasks` context, which the harness provides. The ability takes part in no research: it advertises nothing to read. Distributed through the signed channel.
