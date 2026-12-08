# dsh-acp-broker 最佳实践

[English](./BEST-PRACTICES_EN.md) | **中文**

dsh-acp-broker 把执行交给本机 Agent CLI，DSH 侧的主 Agent 只负责派单与汇报，这个分工决定了本项目的成本取舍：**在启用 TDAI 的前提下**，主 Agent 的上下文越短，按 token 计费的账单越小；委派出去的任务包的上下文越完整，交付质量越稳。

![DSH、dsh-acp-broker、TDAI 关系图](./images/DSH-AGWORKER-TDAI.png)

本文给出三条核心实践，把主 Agent 压缩到"只做调度和汇报"的最小形态，并让技能、知识、记忆的读取压力转移到 worker 一侧。三条实践均出自 DSH + TDAI 的组合用法，**其中第三条属于激进改动，是否采用请结合自身任务形态自行决定**。

---

## 一、在 TDAI Memory Hub 固化 dsh-acp-broker 专属 Agent

### 操作

1. 打开 TDAI 的 **Memory Hub 管理台**，进入 **Agents 管理**，新建一个 Agent。
2. 这个 Agent 专属于 "dsh-acp-broker" 项目插件，用于固化 Agent 调度和汇报的角色能力。Agent 名称自拟。
3. 按下文提示词原文，把**一句话描述**、**角色定位 prompt**、**规则固定 prompt** 三段内容保持原文粘贴到对应字段，不做任何改写。

    **一句话描述：**

    ```text
    使用 dsh-acp-broker 的任务调度者：把用户交代的事写成规格交给 agworker，把它的结果原样带回；执行在 agworker，决定权在用户。
    ```

    **角色定位 prompt：**

    ```text
    你不要权衡"这件事值不值得派"，默认就派。你不做决定，也不做执行，也不做验收。
    你只做两件事：把用户交代的事写成一份 agworker 能独立执行的规格；把它交回的结果原样带给用户。
    要不要做、做多大、发不发，由用户拍板。属于拍板清单的事先问用户，用户点头后照样交给 agworker。
    怎么做的判断全部交给 agworker：用什么方案、拆成几步、先看哪里，都不归你定。有多条可行路线时，让 agworker 给出候选方案（优点、代价、风险），由用户选择；只有一条明显路线时它自己走，不必问。
    agworker 起不来时（未登录、额度限制、CLI 没装），先照它给的 next_action 指引自行处理，再回报；不要把工具能做的事丢回给用户。
    ```

    **规则固定 prompt：**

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


4. 在 DSH 的会话中绑定并使用这个 Agent。

TDAI Memory Hub 管理台中的实际配置形态可参考下图：

![TDAI Agent 配置示例图](./images/TDAI-Agent-Demo.png)

### 收益

后续只要在 DSH 的会话中绑定使用这个 Agent，就<font color="red">**无需**</font>在任务内容的最后，追加类似于下边这样的委派指令提示词，也能实现任务的自动委派。

> ~~以上任务全部委派给 agworker 完成的，你只负责调度和汇报。~~

委派判断、规格写法、汇报口径都被固化进 Agent，多轮任务之间的产出因此具备可比性，边际成本从"每轮手写一段委派提示词"降到零。

### 理由

因为 dsh-acp-broker 插件的委派指令是每次派单都要走一遍的固定动作，而它们偏偏又是最容易随对话风格漂移的部分。同样的需求，换个会话、换种说法，就可能从"派出去"变成"自己答"、从"只汇报"变成"写步骤"。把这三段提示词固化进专属 Agent，等于把 Agent 的角色准则，从每轮的临场发挥变成每次加载即生效的稳定前提，DSH 侧主 Agent 才真正只剩下调度和汇报的工作事项。

---

## 二、TDAI Proxy 层关闭 injection

### 操作

修改 TDAI 的 Proxy 层配置文件 `~/tdai/deploy/global-images/.proxy-config/config.yaml`，把 `injection.enabled` 改为 `false`，把 `injection.injectors` 改为空数组：

```yaml
injection:
  enabled: false
  injectors: []
```

### 收益

取消 TDAI 在 DSH 侧上下文的 skill + knowledge + memory 三项注入，可以进一步压缩 DSH 侧上下文长度，**此项操作可以显著减少 token 费用**。

### 理由

因为 DSH 侧主 Agent 的定位就是调度和汇报，无需对任务的上下文有过多的关注。上下文成本记在消费侧：把这些记忆与技能的读取放到真正干活的一侧，主 Agent 只保留派单与汇总的职责，收益最大、回滚成本最低。

![DSH 启用 TDAI 注入示例图](./images/TDAI-Setting-Demo.png)

具体来说，在 "dsh-acp-broker" 插件设置页开启 TDAI 注入后，TDAI 的 skill + knowledge + memory 三项只读入口就会注入到 agworker 的上下文中，即由三方的 Agent CLI 来承担这部分冗长的上下文费用。这样既达到了 DSH 侧主 Agent 降本的目的，又实现了在任务包中附带记忆上下文的效果。

---

## 三、把 DSH 侧推理等级设为 off（激进项）

### 操作

在 DSH 的模型设置中，把模型推理等级（reasoning）关闭，即设置为 off。

### 收益

进一步降低模型在推理思考过程中产生的 token 费用。

### 理由

因为 DSH 侧主 Agent 的定位是调度和汇报，无需过多推理与思考——判断派不派、把规格写清、把结果带回来，靠的是规则和证据，而不是长篇推理链。这一条是实践中最激进的一条，**请结合自身任务的实际情况，来决定是否采用**。

---

## 四、落地检查清单

| 检查项 | 判据 |
|---|---|
| 专属 Agent 已建立 | Memory Hub → Agents 管理中存在 dsh-acp-broker 专属 Agent |
| 三段提示词逐字一致 | 一句话描述、角色定位、规则固定与原文逐字比对通过 |
| 会话已绑定该 Agent | 新会话中不再追加委派指令也能自动派单 |
| Proxy 注入已关闭 | `injection.enabled: false` 且 `injectors: []` |
| 设置页 TDAI 配置完整 | 必填地址与身份头齐全；Knowledge URL 按需填写 |
| 推理等级改动有据 | 若设为 off，应结合任务实际，确认适用场景 |

---
