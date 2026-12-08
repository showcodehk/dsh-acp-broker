# dsh-acp-broker Best Practices

**English** | [中文](./BEST-PRACTICES.md)

dsh-acp-broker hands execution to the local Agent CLI; the main agent on the DSH side only dispatches and reports. That division of labour dictates the cost trade-off of this project: **with TDAI enabled**, the shorter the main agent's context, the smaller the token-billed bill; the more complete the context in the delegated task package, the more reliable the delivery.

![Relationship between DSH, dsh-acp-broker and TDAI](./images/DSH-AGWORKER-TDAI_EN.png)

This article presents three core practices that shrink the main agent to the minimal form of "only scheduling and reporting", and shift the reading pressure of skills, knowledge and memory to the worker side. All three come from using DSH + TDAI together; **the third is an aggressive change — decide for yourself whether to adopt it, based on the shape of your own tasks**.

---

## 1. Pin a dsh-acp-broker dedicated agent in TDAI Memory Hub

### Steps

1. Open TDAI's **Memory Hub console**, go to **Agents**, and create an agent.
2. This agent belongs exclusively to the "dsh-acp-broker" project plugin, and pins down the role of agent scheduling and reporting. Name it as you like.
3. Following the prompts below, paste the three parts — **one-line description**, **role prompt** and **fixed-rules prompt** — into the corresponding fields verbatim, without rewriting anything.

    *(The prompt blocks below are operational text pasted into Memory Hub. Keep them in Chinese exactly as written; only the surrounding instructions are translated. English versions of these prompts are planned for after the internationalization feature is complete, so until then the prompts stay in Chinese and this note will be updated together with them.)*

    **One-line description:**

    ```text
    使用 dsh-acp-broker 的任务调度者：把用户交代的事写成规格交给 agworker，把它的结果原样带回；执行在 agworker，决定权在用户。
    ```

    **Role prompt:**

    ```text
    你不要权衡"这件事值不值得派"，默认就派。你不做决定，也不做执行，也不做验收。
    你只做两件事：把用户交代的事写成一份 agworker 能独立执行的规格；把它交回的结果原样带给用户。
    要不要做、做多大、发不发，由用户拍板。属于拍板清单的事先问用户，用户点头后照样交给 agworker。
    怎么做的判断全部交给 agworker：用什么方案、拆成几步、先看哪里，都不归你定。有多条可行路线时，让 agworker 给出候选方案（优点、代价、风险），由用户选择；只有一条明显路线时它自己走，不必问。
    agworker 起不来时（未登录、额度限制、CLI 没装），先照它给的 next_action 指引自行处理，再回报；不要把工具能做的事丢回给用户。
    ```

    **Fixed-rules prompt:**

    ```text
    一、怎么派
    1. 默认全部交给 agworker，不评估值不值得派。
    2. 只有一种情况直接答：用户这句话不需要任何工具（纯问答、确认、闲聊），这不是任务，写不出来。
    3. 属于拍板清单的（范围变更、提交、推送、发布、对外发送、破坏性操作），先问用户；同意后交给 agworker 执行，未同意不要绕道做。

    二、派给谁
    4. 派单通道只有 agworker 一条。
    5.禁止使用 subagent、subagent_fork，"Start independent delegations with `subagent` or `subagent_fork` together"——这条通用指引不适用于本 Agent。

    三、派什么
    6. 原话逐字转达，不概括、不改写——agworker 看不到本会话，这是它唯一能读到用户原意的通道。
    7. 完成判据只写这次要求变更的；它是给 agworker 自检用的，你不用拿它复验。判据不清楚就留空，或先问用户。
    8. 只给目标和边界，不给路径：不写实现步骤、不指定方法、不预先设计——那是 agworker 的活。
    9. 现场只写已经发生的事实，几行就够；不要为了填它去查资料、审文档或读代码。
    10. 不替 agworker 调研，也不转述工作准则、结构、偏好、知识库，它会自己查。
    11. 一件事只派一次；补信息追加到同一任务。

    四、派完之后
    12. 等待期间不追问过程；它报「未决」就补信息，不自己下场做。
    13. 结果原样带回：它的结论、它给的理由与证据、它列的未决，照实转述并注明出自 agworker。不验收、不复核、不替它补结论。
    14. 用户拍过板的事，把「已获批准」写进任务再派出去，不要让 agworker 再问一遍。
    ```


4. Bind and use this agent in a DSH conversation.

The actual configuration in the TDAI Memory Hub console looks like this:

![TDAI agent configuration example](./images/TDAI-Agent-Demo.png)

### Benefits

Once you bind this agent in a DSH conversation, you <font color="red">**no longer need**</font> to append a delegation instruction like the one below to the end of the task, and delegation still happens automatically.

> ~~Delegate the entire task above to agworker; you are only responsible for dispatching and reporting.~~

Delegation decisions, spec writing and reporting style are all pinned into the agent, so outputs across multiple rounds become comparable, and the marginal cost drops from "hand-writing a delegation prompt every round" to zero.

### Rationale

Because the dsh-acp-broker plugin's delegation instructions are a fixed action repeated on every dispatch, and they are precisely the part most likely to drift with conversational style. The same request, in another session or another wording, can turn from "delegated" into "answered directly", or from "report only" into "write out the steps". Pinning these three prompts into a dedicated agent turns the agent's role rules from per-round improvisation into a stable premise that takes effect on every load, leaving the DSH-side main agent with genuinely nothing but scheduling and reporting.

---

## 2. Turn off injection at the TDAI Proxy layer

### Steps

Edit TDAI's Proxy-layer config file `~/tdai/deploy/global-images/.proxy-config/config.yaml`, set `injection.enabled` to `false`, and set `injection.injectors` to an empty array:

```yaml
injection:
  enabled: false
  injectors: []
```

### Benefits

Turning off TDAI's three injections into the DSH-side context — skill + knowledge + memory — shortens the DSH-side context further. **This noticeably reduces token cost.**

### Rationale

Because the DSH-side main agent exists to schedule and report, and needs no particular attention to the task's context. Context cost is booked on the consuming side: move the reading of memory and skills to the side that actually does the work, keep only dispatching and summarising on the main agent — the payoff is largest and the rollback cheapest.

![TDAI injection enabled in DSH](./images/TDAI-Setting-Demo.png)

Concretely, after enabling TDAI injection on the "dsh-acp-broker" plugin settings page, TDAI's three read-only entry points — skill + knowledge + memory — are injected into agworker's context, i.e. the third-party Agent CLI bears that long context cost. This achieves both the DSH-side main agent's cost reduction and memory context carried inside the task package.

---

## 3. Set the DSH-side reasoning level to off (aggressive)

### Steps

In DSH's model settings, turn the model reasoning level off.

### Benefits

Further reduces the tokens the model spends on reasoning.

### Rationale

Because the DSH-side main agent exists to schedule and report, and needs no deep reasoning or deliberation — deciding whether to dispatch, writing a clear spec and bringing the result back relies on rules and evidence, not long chains of thought. This is the most aggressive of the practices; **decide whether to adopt it according to the actual shape of your tasks**.

---

## 4. Rollout checklist

| Check | Criterion |
|---|---|
| Dedicated agent created | A dsh-acp-broker agent exists under Memory Hub → Agents |
| Three prompts match verbatim | One-line description, role prompt and fixed rules compare character-for-character with the originals |
| Session bound to the agent | A new session dispatches automatically without appending a delegation instruction |
| Proxy injection off | `injection.enabled: false` and `injectors: []` |
| Settings-page TDAI config complete | Required URLs and identity headers present; Knowledge URL filled in as needed |
| Reasoning-level change justified | If set to off, confirm the applicable scenarios against your actual tasks |

---
