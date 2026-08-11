# Polymarket Taker Bot Signal Dash

面向初学者的 **本地信号看板**，用于观察 Polymarket 风格的 **BTC 5 分钟涨/跌（Up/Down）** 市场。

它会拉取交易所实时 BTC 价格、绘制短周期概率曲线、显示 Polymarket 的 UP/DN 卖价，并记录 **模拟（paper）** 买入，方便新手直观看到：信号窗口、盘口价格、持仓是如何对齐的。

> 本开源项目是学习 / 看盘工具。  
> **完整交易机器人与实盘策略并不包含在此仓库中。**

**English docs:** [README.md](./README.md)

**实盘主页：** [polymarket.com/@takerner](https://polymarket.com/@takerner)  
**购买完整机器人源码 / 商业授权：** Telegram [@billsheng](https://t.me/billsheng)

<video src="https://github.com/user-attachments/assets/08fe218a-8fdb-4f28-ab62-01907eb40363" controls width="100%">
  当前浏览器不支持内嵌视频。
</video>

**观看 / 下载验证录屏：** [docs/verify-results.mp4](docs/verify-results.mp4)

---

## 这是什么

Polymarket 上有一类短周期市场，例如：*“未来 5 分钟 BTC 会涨还是跌？”*

- **UP** 份额 ≈ “收盘更高”的市场价格  
- **DN** 份额 ≈ “收盘更低”的市场价格  
- 价格大致在 `0`～`1` 之间（看起来像概率，但其实是 **可成交的卖价**）

这个看板帮助你同时看到：

1. 期货交易所上的实时 **BTC**（例如 Binance）
2. 本地的 **模型概率** 曲线（教学用示意信号，不是公开的完整策略配方）
3. Polymarket 盘口上的实时 **UP / DN 卖价**
4. 演示信号触发时的 **模拟持仓**
5. 窗口 **剩余时间** 与简单成交日志

真实 Polymarket BTC 5 分钟市场的结算基于 **Chainlink TWAP**，不是随便用某个交易所最新价。详见 [Polymarket Chainlink TWAP 文档](https://docs.polymarket.com/market-data/chainlink-twap)。

---

## 看板导览

### 1）信号事件 → 买入 DN（做空侧入场）

![Signal event DN entry](docs/dash-flip.png)

这张截图记录的是一次 **实时信号事件**，并触发 **买入 DN（跌侧）** 入场。

建议自上而下当作执行流水来读：

| 层级 | 发生了什么 |
|------|------------|
| BTC / 盘口 | 标的价格与 Polymarket 卖价进入可交易状态 |
| 信号图 | 本地概率 / 事件曲线触及入场条件 |
| 持仓图 | 事件发生时 **DN 库存抬升**（右侧标注本次数量） |
| 成交日志 | 确认 **DN 开仓 / 翻仓**，含卖价、份额与时间戳 |

用专业流程表述即：

```text
市场状态变化  →  信号事件触发  →  记录 DN 买入  →  更新持仓与成本
```

看板的价值在于把 **信号时点、成交价格、持仓数量** 放在同一屏核对：DN 入场是否对齐事件（而非随意点击），并继续观察后续若补上 UP，配对仓的 **总成本 + 手续费是否仍低于 $1**（见第 2 节）。

> 再次说明：开源 UI 演示的是「事件 → 入场」闭环。精确触发阈值与实盘风控属于私有机器人，不在本教学包中公开。

### 2）配对成本：当 UP + DN（含手续费）低于 $1

![Pair cost example](docs/dash-dn-open.png)

在二元涨跌市场中，结算时 **必有一侧兑现 $1，另一侧为 $0**。若你持有匹配的 **UP + DN 配对仓**，无论 BTC 最终涨跌，每对份额的兑付都是 **$1**。

因此有一条清晰的会计关系：

```text
锁定利润 ≈ $1 − (UP 成本 + DN 成本) − 手续费
```

当 **配对总成本在计入手续费后仍低于 1** 时，仓位在结算层面具备结构性优势——利润来自“用低于面值的价格买下完整二元兑付”，而不是单纯赌 BTC 方向。

如何专业地阅读这张截图：

| 区域 | 关注点 |
|------|--------|
| 上图 | 实时 **UP 卖价** 与 **DN 卖价** — 重点看两者之和，而非单边 |
| 中图 | 用于择时 / 加仓的信号曲线 |
| 持仓图 | 入场侧库存建立（此处为 **DN** 成交） |
| 底图 | 推动盘口变化的 BTC 走势 |
| 右侧栏 / 日志 | 成交价、数量与累计成本 — 核对含费后的配对算术 |

上图所示结果强调的是：盘口与成交处于 **含手续费后的有效配对成本低于平价（par）** 的状态。截图要表达的是系统捕获 **正的结算价差**，而不是“因为 BTC 下跌所以猜 DN”。

> 教学提示：开源界面的模拟成交用于说明原理。实盘费率、滑点与未完成对冲仍可能吞噬优势——请自行按 UP+DN+手续费复核。

---

## 快速开始

**环境要求：** Node.js 20+

```bash
git clone <this-repo>
cd takerner-signal-dash-git
npm install
cp .env.example .env   # Windows: copy .env.example .env
npm run dev
```

浏览器打开 [http://127.0.0.1:5002/](http://127.0.0.1:5002/)。

常用环境变量（可自行试验）：

| 变量 | 含义 |
|------|------|
| `BTC_PRICE_SOURCE` / `FUTURES_VENUE` | 图表与成交源（`binance`、`okx`、`bybit` 等） |
| `PORT` | HTTP 端口（默认 `5002`） |
| `MODE` | `local` = 本地行情；`proxy` = 转发其他 `/replay` |

本 README **不会**公开专有开平仓配方。`.env` 中的阈值与模型细节仅供你自己实验。

---

## 模块如何连接（高层）

```text
交易所期货成交  ──►  本地概率图
Polymarket Gamma/CLOB  ──►  UP/DN 卖价 + 市场 slug
Chainlink TWAP (RTDS)  ──►  教学用结算 / PTB 展示
SSE /replay            ──►  UI 图表 + 可选外部消费者
```

公开 HTTP 接口：

| 路径 | 作用 |
|------|------|
| `/` | 看板页面 |
| `/replay` | SSE 事件流（tick、买入、持仓、结算结果） |
| `/api/history` | 已结算窗口历史 JSON |
| `/api/meta` | 行情源 / 接口元数据 |
| `/api/params` | 字段名说明（对接用） |

---

## 可选：用自己的机器人订阅 `/replay`

若你自建（或购买）独立机器人，可指向本地流：

```env
SIGNAL_SSE_URL=http://127.0.0.1:5002/replay
```

本仓库开源部分是 **看盘 / 模拟实验室**。实盘下单、风控与商业策略在教育包之外。

---

## 测试

```bash
npm test
```

---

## 技术栈

- TypeScript / Node（ESM）
- Fastify HTTP + SSE
- `ws` 连接交易所与 Polymarket RTDS
- Zod + dotenv 配置

---

## 联系方式与商业机器人

| | |
|--|--|
| Polymarket | [polymarket.com/@takerner](https://polymarket.com/@takerner) |
| Telegram | [@billsheng](https://t.me/billsheng) — **购买完整机器人源码请私信** |

欢迎对 **看板 / 教育层** 提交开源贡献。  
关于 **私有交易机器人**、授权或定制部署：请在 Telegram 联系 **@billsheng**。

---

## 免责声明

本软件仅供 **教育与研究**。加密货币与预测市场交易存在重大亏损风险。截图与模拟成交不构成业绩保证，也不构成投资建议。如何使用本代码及投入任何资金，责任由你自行承担。
