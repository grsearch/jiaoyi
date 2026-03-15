# Jupiter SOL 自动交易机器人（Webhook）

按你的策略服务器信号格式实现：

- 买入端点：`POST /webhook/new-token`
- 卖出端点：`POST /force-sell`
- 默认买入金额：`0.5 SOL`（可配置）
- 滑点：`3%`（`SLIPPAGE_BPS=300`）
- 优先费：`0.00002 SOL`（`PRIORITY_FEE_LAMPORTS=20000`）
- 防 sandwich：
  - `restrictIntermediateTokens=true`
  - 可选 `JITO_BLOCK_ENGINE_URL` 走私有 relay

## 1) 安装

```bash
npm install
```

## 2) 配置环境变量

```bash
cp .env.example .env
```

关键项：

- `PORT=3002`
- `JUPITER_API_KEY=<你的 PRO I key>`
- `WALLET_PRIVATE_KEY_BASE58=<交易钱包私钥 base58>`
- `BUY_SOL_AMOUNT=0.5`
- `SLIPPAGE_BPS=300`
- `PRIORITY_FEE_LAMPORTS=20000`

## 3) 启动

```bash
npm start
```

## 4) 买入信号

- 端点：`POST http://localhost:3002/webhook/new-token`
- 功能：收到新代币地址后，自动买入固定 SOL 金额（默认 `0.5 SOL`）

请求体：

```json
{
  "mint": "代币合约地址（必须）",
  "symbol": "代币符号（可选）",
  "price": 0.5,
  "reason": "买入理由（可选）",
  "signal": "BUY"
}
```

cURL 示例：

```bash
curl -X POST http://localhost:3002/webhook/new-token \
  -H "Content-Type: application/json" \
  -d '{"mint": "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R", "symbol": "RAY"}'
```

## 5) 卖出信号

- 端点：`POST http://localhost:3002/force-sell`
- 功能：强制卖出指定代币全部持仓，三层回退：
  1. Jupiter 默认路由
  2. Raydium-only（via Jupiter dexes）
  3. Meteora-only（via Jupiter dexes）

请求体：

```json
{
  "mint": "代币合约地址（必须）",
  "symbol": "代币符号（可选）",
  "signal": "SELL"
}
```

cURL 示例：

```bash
curl -X POST http://localhost:3002/force-sell \
  -H "Content-Type: application/json" \
  -d '{"mint": "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R", "signal": "SELL"}'
```

## 6) 健康检查

- `GET http://localhost:3002/health`

## 7) 说明

1. 机器人会直接签名并发送链上交易，请使用专用热钱包。
2. 建议接入私有 RPC / Jito relay，进一步降低 MEV 风险。
3. 主网前先用小额资金验证你的策略服务器信号流程。
