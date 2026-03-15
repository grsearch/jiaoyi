import 'dotenv/config';
import express from 'express';
import bs58 from 'bs58';
import {
  Connection,
  Keypair,
  PublicKey,
  VersionedTransaction,
  LAMPORTS_PER_SOL,
} from '@solana/web3.js';

const SOL_MINT = 'So11111111111111111111111111111111111111112';
const TOKEN_PROGRAM_ID = new PublicKey('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA');

const SELL_FALLBACKS = [
  { label: 'jupiter-default' },
  { label: 'raydium-only', dexes: 'Raydium' },
  { label: 'meteora-only', dexes: 'Meteora+DLMM,Meteora' },
];

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required env var: ${name}`);
  }
  return value;
}

function loadWallet() {
  const privateKeyBase58 = requireEnv('WALLET_PRIVATE_KEY_BASE58');
  const secret = bs58.decode(privateKeyBase58);
  return Keypair.fromSecretKey(secret);
}

class JupiterBot {
  constructor() {
    this.rpcUrl = requireEnv('SOLANA_RPC_URL');
    this.jupiterApiBase = process.env.JUPITER_API_BASE || 'https://api.jup.ag/swap/v1';
    this.jupiterApiKey = requireEnv('JUPITER_API_KEY');
    this.slippageBps = Number.parseInt(process.env.SLIPPAGE_BPS || '300', 10);
    this.priorityFeeLamports = Number.parseInt(process.env.PRIORITY_FEE_LAMPORTS || '20000', 10);
    this.buySolAmount = Number.parseFloat(process.env.BUY_SOL_AMOUNT || '0.5');
    this.jitoBlockEngineUrl = process.env.JITO_BLOCK_ENGINE_URL;

    this.connection = new Connection(this.rpcUrl, {
      commitment: 'confirmed',
    });
    this.wallet = loadWallet();
  }

  getHeaders() {
    return {
      'Content-Type': 'application/json',
      'x-api-key': this.jupiterApiKey,
    };
  }

  async getQuote(inputMint, outputMint, amount, options = {}) {
    const params = new URLSearchParams({
      inputMint,
      outputMint,
      amount: amount.toString(),
      slippageBps: this.slippageBps.toString(),
      restrictIntermediateTokens: 'true',
    });

    if (options.dexes) {
      params.set('dexes', options.dexes);
    }

    const response = await fetch(`${this.jupiterApiBase}/quote?${params.toString()}`, {
      method: 'GET',
      headers: this.getHeaders(),
    });

    if (!response.ok) {
      throw new Error(`Quote failed: ${response.status} ${await response.text()}`);
    }

    return response.json();
  }

  async getSwapTransaction(quoteResponse) {
    const body = {
      quoteResponse,
      userPublicKey: this.wallet.publicKey.toBase58(),
      wrapAndUnwrapSol: true,
      dynamicComputeUnitLimit: true,
      prioritizationFeeLamports: this.priorityFeeLamports,
    };

    const response = await fetch(`${this.jupiterApiBase}/swap`, {
      method: 'POST',
      headers: this.getHeaders(),
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      throw new Error(`Swap build failed: ${response.status} ${await response.text()}`);
    }

    return response.json();
  }

  async sendRawTransaction(base64Tx) {
    const txBuffer = Buffer.from(base64Tx, 'base64');
    const transaction = VersionedTransaction.deserialize(txBuffer);
    transaction.sign([this.wallet]);
    const serialized = transaction.serialize();

    if (this.jitoBlockEngineUrl) {
      const bundleSig = await this.sendViaJito(serialized);
      return { txid: bundleSig, channel: 'jito' };
    }

    const signature = await this.connection.sendRawTransaction(serialized, {
      skipPreflight: false,
      maxRetries: 3,
    });

    const latestBlockhash = await this.connection.getLatestBlockhash('confirmed');
    await this.connection.confirmTransaction({
      signature,
      blockhash: latestBlockhash.blockhash,
      lastValidBlockHeight: latestBlockhash.lastValidBlockHeight,
    });

    return { txid: signature, channel: 'rpc' };
  }

  async sendViaJito(serializedTx) {
    const txBase64 = Buffer.from(serializedTx).toString('base64');
    const response = await fetch(this.jitoBlockEngineUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'sendBundle',
        params: [[txBase64]],
      }),
    });

    if (!response.ok) {
      throw new Error(`Jito relay failed: ${response.status} ${await response.text()}`);
    }

    const json = await response.json();
    if (json.error) {
      throw new Error(`Jito sendBundle error: ${JSON.stringify(json.error)}`);
    }

    return json.result;
  }

  async getTokenBalanceBaseUnits(mintAddress) {
    const owner = this.wallet.publicKey;
    const mint = new PublicKey(mintAddress);

    const tokenAccounts = await this.connection.getTokenAccountsByOwner(owner, {
      mint,
      programId: TOKEN_PROGRAM_ID,
    });

    let amount = 0n;
    for (const account of tokenAccounts.value) {
      const accountInfo = await this.connection.getTokenAccountBalance(account.pubkey);
      amount += BigInt(accountInfo.value.amount);
    }

    return amount;
  }

  async executeSwap(inputMint, outputMint, amount, routeOptions = {}) {
    const quote = await this.getQuote(inputMint, outputMint, amount, routeOptions);
    const swapTx = await this.getSwapTransaction(quote);
    const txResult = await this.sendRawTransaction(swapTx.swapTransaction);

    return {
      ...txResult,
      route: routeOptions.label || 'default',
    };
  }

  async buyToken(tokenMint) {
    const amount = BigInt(Math.floor(this.buySolAmount * LAMPORTS_PER_SOL));
    return this.executeSwap(SOL_MINT, tokenMint, amount);
  }

  async forceSellWithFallbacks(tokenMint) {
    const totalBalance = await this.getTokenBalanceBaseUnits(tokenMint);
    if (totalBalance === 0n) {
      throw new Error(`No balance to sell for mint ${tokenMint}`);
    }

    const errors = [];
    for (const fallback of SELL_FALLBACKS) {
      try {
        const result = await this.executeSwap(tokenMint, SOL_MINT, totalBalance, fallback);
        return {
          ...result,
          fallbackUsed: fallback.label,
        };
      } catch (error) {
        errors.push(`${fallback.label}: ${error.message}`);
      }
    }

    throw new Error(`All sell fallbacks failed. ${errors.join(' | ')}`);
  }
}

const app = express();
app.use(express.json());

const bot = new JupiterBot();

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    wallet: bot.wallet.publicKey.toBase58(),
    slippageBps: bot.slippageBps,
    priorityFeeLamports: bot.priorityFeeLamports,
    buySolAmount: bot.buySolAmount,
    mevChannel: bot.jitoBlockEngineUrl ? 'jito-private-relay' : 'public-rpc',
    supportedSignals: {
      buy: 'POST /webhook/new-token',
      sell: 'POST /force-sell',
    },
  });
});

app.post('/webhook/new-token', async (req, res) => {
  try {
    const { mint, symbol, price, reason, signal = 'BUY' } = req.body || {};
    if (!mint) {
      return res.status(400).json({ error: 'mint is required' });
    }

    if (signal !== 'BUY') {
      return res.status(400).json({ error: 'signal must be BUY' });
    }

    const result = await bot.buyToken(mint);
    return res.json({
      ok: true,
      signal,
      mint,
      symbol: symbol || null,
      price: price ?? null,
      reason: reason || null,
      buySolAmount: bot.buySolAmount,
      ...result,
    });
  } catch (error) {
    console.error('[New Token Webhook Error]', error);
    return res.status(500).json({
      ok: false,
      error: error.message,
    });
  }
});

app.post('/force-sell', async (req, res) => {
  try {
    const { mint, symbol, signal = 'SELL' } = req.body || {};
    if (!mint) {
      return res.status(400).json({ error: 'mint is required' });
    }

    if (signal !== 'SELL') {
      return res.status(400).json({ error: 'signal must be SELL' });
    }

    const result = await bot.forceSellWithFallbacks(mint);
    return res.json({
      ok: true,
      signal,
      mint,
      symbol: symbol || null,
      ...result,
    });
  } catch (error) {
    console.error('[Force Sell Error]', error);
    return res.status(500).json({
      ok: false,
      error: error.message,
    });
  }
});

const port = Number.parseInt(process.env.PORT || '3002', 10);
app.listen(port, '0.0.0.0', () => {
  console.log(`Jupiter webhook bot listening on port ${port}`);
  console.log(`Wallet: ${bot.wallet.publicKey.toBase58()}`);
});
