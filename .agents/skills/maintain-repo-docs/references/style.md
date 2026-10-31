# Page Style

## Summary

页面写作应便于读者快速理解、扫描和准确检索

优先使用简短 Summary、明确的技术语言、稳定术语、适当的章节分隔、折叠的深入内容，以及克制的强调方式

## Table of Contents

- [Page Style](#page-style)
  - [Summary](#summary)
  - [Table of Contents](#table-of-contents)
  - [Short summary](#short-summary)
  - [Controlled technical writing](#controlled-technical-writing)
    - [中文与英文术语](#中文与英文术语)
  - [Section separators](#section-separators)
  - [Foldable content sections](#foldable-content-sections)
  - [Emphasis discipline](#emphasis-discipline)
  - [Dev Note](#dev-note)

## Short summary

适用通用页面结构的正式文档，应以简短的 Summary 开始

使用三至五句话，组成一个自然段，说明：

1. 读者能够完成或观察到什么
2. 为什么需要了解该主题
3. 主要工作方式
4. 最重要的限制

Table of Contents 和正文负责详细内容

具体位置与章节顺序由 [structure-hierarchy.md](structure-hierarchy.md) 规定

对于模块 README，Summary 应描述读者可使用的能力，而不是内部类型、注册信息或组件身份

只有当读者直接使用某个标识符进行配置、执行命令或调用公共 API 时，才需要在 Summary 中出现该标识符

## Controlled technical writing

采用明确、稳定、直接的技术表达，尤其要确保 Agent 和不了解项目的开发者能够正确理解

- **明确执行主体和动作。** 当主体影响行为含义时，应直接命名主体，优先使用主动表达
- **每个概念使用稳定术语。** 不为了修辞变化而轮换同义词
- **优先使用直接动词。** 避免把具体操作包装成抽象名词和模糊表达
- **每句话只表达一个主要指令。** 三个或更多独立步骤或条件使用列表
- **拆分过长的条件链。** 每个自然段围绕一个主要主题
- **删除没有依据的质量评价和过度保留措辞。** 但必须保留来源包含的每项事实及其不确定性

### 中文与英文术语

正文使用中文，技术术语优先保留通行的英文原文

代码标识符、API、类型、配置项、命令、协议和官方产品名称保持不变

同一技术概念在不同页面中使用一致的术语

以是否能够准确表达条件和关系判断中文句子长度，不使用英语单词数限制中文句长

不得仅为了缩短句子而删除或强化：

- 必须、可以、禁止等约束强度
- 时间和顺序要求
- 例外条件
- 数字和范围
- 失败保证
- 其他影响行为契约的事实

当拆分句子会破坏条件之间的关系时，应保留较长但准确的表达

ADR 遵循其独立的英文写作规范

## Section separators

适用通用页面结构的正式文档，应在主要内容部分之间使用 Markdown 水平分隔线：

```markdown
-----
```

水平线单独占一行，前后留有空行

紧贴段落的水平线可能被解析成 Setext 标题，必须避免

分隔线用于区分页面主要部分，不代替标题层级

对于具有固定格式或强制章节顺序的文件，不得使用分隔线破坏其结构

## Foldable content sections

较长的开发者内容和最终 Dev Note 应通过 GitHub 原生 `<details>`、`<summary>` 折叠

章节标题及其 Anchor 保持可见，只折叠其下的内容

示例：

```markdown
<a id="implementation-details"></a>

## Implementation details

<details>
<summary>展开实现细节</summary>

这里说明模块的内部设计

</details>
```

使用折叠内容时：

- `<summary>` 后留一个空行
- 内部 Markdown 正文从第 0 列开始，避免缩进后被解析成代码块
- `</details>` 前留一个空行
- 确保内部的标题、列表、表格和链接能够正常解析
- 保持可见标题和 Anchor，方便直接导航

折叠区域应解释整体设计、主要组件和必要的数据流

具体的 API、字段及实现细节应链接到其权威来源

不要通过折叠内容复制完整的 API、Event Payload 或 JSDoc 清单

对于具有固定章节要求的文档，应保留正确的 H2/H3 层级以及 Anchor 位置

当最终 Dev Note 位于某个强制章节内部时，应按照对应格式使用适当的标题层级

## Emphasis discipline

只对真正改变读者行为的条件或关键比较使用粗体

避免全文不断出现粗体、大写和夸张的强调词

在 Benchmark 表格中，可以突出列标题和每行的最佳值，方便读者比较

强调应帮助读者识别重要差异，不能取代准确的技术陈述

## Dev Note

None.