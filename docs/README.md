# 蒸汽母管项目文档索引

| 文档 | 内容 |
| --- | --- |
| [01-图例.md](./01-图例.md) | 阀门/压机/储汽现行图例与一页已废止旧图例（供扫描演练） |
| [02-三通管网来源与更新办法.md](./02-三通管网来源与更新办法.md) | 三通供汽管网的 spec 来源、重建步骤与管线拆并后的更新流程 |
| [03-两种核账对照.md](./03-两种核账对照.md) | 阀门连通分量核账 vs 沿压机回溯蒸汽来源，在切断唯一通路关卡的实测分歧 |
| [04-守恒检查.md](./04-守恒检查.md) | 五类守恒检查、源端供给约束、单管增接与停机交叉检查 |
| [05-破坏练习.md](./05-破坏练习.md) | 故意破坏一个引用、用维护工具定位并修正复查的完整流程 |
| [ledger/](./ledger/) | 维护工具生成的逐批账目（每个内置关卡一份，含箭头变化解释） |

## 常用命令

```bash
npm test                 # 引擎确定性结算测试
npm run test:ui          # 工坊沙盘 Playwright 冒烟（需可用浏览器）
npm run maintain         # 全量维护核对 + 重新生成逐批账目
node tools/maintain.mjs legend docs/01-图例.md
node tools/maintain.mjs spec examples/exercise.broken.spec.json
node tools/maintain.mjs crosscheck
```
