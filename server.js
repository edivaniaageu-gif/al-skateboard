const express = require('express');
const { randomUUID } = require('crypto');
const catalog = require('./catalog.json');

const app = express();
app.use(express.json({ limit: '32kb' }));

const allowedOrigin = 'https://edivaniaageu-gif.github.io';
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin === allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.get('/', (_req, res) => res.send('A.L Skateboard API online.'));
app.post('/api/create-order', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const token = process.env.MP_ACCESS_TOKEN;
  if (!token) {
    return res.status(503).json({ error: 'Pagamento ainda não configurado na hospedagem.' });
  }

  try {
    const entries = req.body && req.body.items;
    if (!Array.isArray(entries) || entries.length === 0 || entries.length > 50) {
      return res.status(400).json({ error: 'Carrinho inválido.' });
    }

    const items = [];
    for (const entry of entries) {
      const id = String(entry.id || '');
      const quantity = Number(entry.quantity);
      const product = catalog.products.find(p => p.id === id && p.active);
      if (!product || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
        return res.status(400).json({ error: 'Produto ou quantidade inválida. Atualize a página e tente novamente.' });
      }
      items.push({
        id: product.id,
        title: product.title,
        quantity,
        currency_id: 'BRL',
        unit_price: product.unit_price
      });
    }

    const total = items.reduce((sum, item) => sum + item.unit_price * item.quantity, 0);
    if (!Number.isFinite(total) || total <= 0 || total > 100000) {
      return res.status(400).json({ error: 'Valor total do pedido inválido.' });
    }

    const mpResponse = await fetch('https://api.mercadopago.com/checkout/preferences', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': randomUUID()
      },
      body: JSON.stringify({
        items,
        external_reference: `al-skate-${Date.now()}`,
        statement_descriptor: 'AL SKATEBOARD'
      })
    });

    const result = await mpResponse.json();
    if (!mpResponse.ok) {
      console.error('Mercado Pago error:', result);
      return res.status(502).json({ error: 'Não foi possível criar o pagamento. Confira as credenciais do Mercado Pago.' });
    }
    if (!result.init_point) {
      console.error('Mercado Pago did not return init_point:', result);
      return res.status(502).json({ error: 'O Mercado Pago não retornou o link de pagamento.' });
    }

    return res.json({ checkout_url: result.init_point, order_id: result.id });
  } catch (error) {
    console.error('Checkout error:', error);
    return res.status(500).json({ error: 'Erro interno ao preparar o pagamento.' });
  }
});

const port = process.env.PORT || 3000;
app.listen(port, () => console.log(`A.L Skateboard API running on port ${port}`));
