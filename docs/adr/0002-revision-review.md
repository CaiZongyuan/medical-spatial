# 用独立的审核记录确定认可版本

人和 Agent 可以从同一分割并行编辑。Core 为每条草稿保存独立进度，将提审内容固定到具体修订，只有授权的人批准后才更新该分割的认可版本。审核决定与内容分开持久化，使已引用的掩膜、测量和审核证据始终能对应到当时的数据。

## 取舍

Open Artifacts 的 Docs 按作者和会话归组历史，Agent 恢复旧内容时用 `ifRev` 校验当前版本，并以 `restoredFrom` 标示来源。Docs 允许直接编辑，也提供由人裁决的建议模式。影像侧借鉴归组展示与追加式恢复，归组只影响历史面板，每份已提交修订均可独立引用。[Docs 历史实现](https://github.com/openartifactsai/open-artifacts/blob/95e061f7fbdd9870ad3e1fb544f0d26c29e0cc69/packages/docs-core/src/history.ts#L81) · [恢复约定](https://github.com/openartifactsai/open-artifacts/blob/95e061f7fbdd9870ad3e1fb544f0d26c29e0cc69/artifact-types/docs/reference/versions.md) · [建议模式](https://github.com/openartifactsai/open-artifacts/blob/95e061f7fbdd9870ad3e1fb544f0d26c29e0cc69/artifact-types/docs/reference/suggestions.md)

医学分割中的肝脏、病灶和血管可能重叠。逐对象独立批准可能组合出审核者从未一起看过的掩膜，故首期按整个分割集合提审。人和 Agent 各自保存草稿，审核绑定候选内容、校验结果和当时的认可版本。代价是多一次明确的批准动作，且同一集合上即使两处修改互不相交，先获准的修改也会让另一份候选需要重新比较。

## 验证与演进

用同一基线的两个候选并发批准，验证仅一个获准、重试返回原回执、恢复创建新修订且旧测量仍能复现。验证待实施。单人研究模式允许持审核权限的作者显式自审。将来若要求双人复核，可变更审核策略并记录策略版本，既有修订及其审核记录仍可查证。具体约束见[实施计划第 5.5 节](../plan.md#55-修订草稿与审核)。
