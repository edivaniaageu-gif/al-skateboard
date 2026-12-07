
const express = require('express');
const { randomUUID, createHmac, timingSafeEqual } = require('crypto');
const catalog = require('./catalog.json');

const app = express();
app.use(express.json({ limit: '32kb' }));

app.use((req, res, next) => {
  if (req.path === '/api/webhook') {
    console.log('ACESSO AO WEBHOOK:', {
      metodo: req.method,
      caminho: req.originalUrl,
      origem: req.headers.origin || 'não informada',
      horario: new Date().toISOString()
    });

    res.on('finish', () => {
      console.log('RESPOSTA DO WEBHOOK:', {
        status: res.statusCode,
        horario: new Date().toISOString()
      });
    });
  }
  next();
});
      metodo: req.method,
      caminho: req.originalUrl,
      origem: req.headers.origin || 'não informada',
      horario: new Date().toISOString()
    });
  }
  next();
});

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

app.get('/', (_req, res) => {
  res.send('A.L Skateboard API online.');
});

// Criação do checkout
app.post('/api/create-order', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const token = process.env.MP_ACCESS_TOKEN;

  if (!token) {
    return res.status(503).json({
      error: 'Pagamento ainda não configurado na hospedagem.'
    });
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
        return res.status(400).json({
          error: 'Produto ou quantidade inválida.'
        });
      }

      items.push({
        id: product.id,
        title: product.title,
        quantity,
        currency_id: 'BRL',
        unit_price: product.unit_price
      });
    }

    const total = items.reduce(
      (sum, item) => sum + item.unit_price * item.quantity, 0
    );

    if (!Number.isFinite(total) || total <= 0 || total > 100000) {
      return res.status(400).json({ error: 'Valor total inválido.' });
    }

    const mpResponse = await fetch(
      'https://api.mercadopago.com/checkout/preferences',
      {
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
      }
    );

    const result = await mpResponse.json();

    if (!mpResponse.ok || !result.init_point) {
      console.error('Erro ao criar checkout:', result);
      return res.status(502).json({
        error: 'Não foi possível criar o pagamento.'
      });
    }

    return res.json({
      checkout_url: result.init_point,
      order_id: result.id
    });

  } catch (error) {
    console.error('Erro no checkout:', error);
    return res.status(500).json({ error: 'Erro interno no checkout.' });
  }
});

// Recebimento das notificações do Mercado Pago
app.post('/api/webhook', async (req, res) => {
  const token = process.env.MP_ACCESS_TOKEN;
  const secret = process.env.MP_WEBHOOK_SECRET;

  if (!token || !secret) {
    return res.status(503).send('Configuração pendente.');
  }

  try {
    const paymentId = String(
      req.query['data.id'] || req.body?.data?.id || ''
    );

    const xSignature = req.headers['x-signature'];
    const requestId = req.headers['x-request-id'];

    if (!paymentId || !xSignature || !requestId) {
      return res.status(400).send('Notificação incompleta.');
    }

    const parts = Object.fromEntries(
      xSignature.split(',').map(part => {
        const [key, ...value] = part.trim().split('=');
        return [key, value.join('=')];
      })
    );

    const ts = parts.ts;
    const receivedHash = parts.v1;

    if (!ts || !receivedHash) {
      return res.status(401).send('Assinatura inválida.');
    }

    const manifest =
      `id:${paymentId.toLowerCase()};request-id:${requestId};ts:${ts};`;

    const expectedHash = createHmac('sha256', secret)
      .update(manifest)
      .digest('hex');

    const received = Buffer.from(receivedHash, 'hex');
    const expected = Buffer.from(expectedHash, 'hex');

    if (
      received.length !== expected.length ||
      !timingSafeEqual(received, expected)
    ) {
      return res.status(401).send('Assinatura não confere.');
    }

    // Consulta o pagamento diretamente no Mercado Pago
    const mpResponse = await fetch(
      `https://api.mercadopago.com/v1/payments/${encodeURIComponent(paymentId)}`,
      {
        headers: {
          Authorization: `Bearer ${token}`
        }
      }
    );

    const payment = await mpResponse.json();

    if (!mpResponse.ok) {
      console.error('Erro ao consultar pagamento:', payment);
      return res.status(502).send('Não foi possível consultar o pagamento.');
    }

    console.log('Notificação Mercado Pago recebida:', {
      payment_id: payment.id,
      status: payment.status,
      external_reference: payment.external_reference
    });

    return res.status(200).send('Notificação recebida.');

  } catch (error) {
    console.error('Erro no webhook:', error);
    return res.status(500).send('Erro interno.');
  }
});

const port = process.env.PORT || 3000;

app.listen(port, () => {
  console.log(`A.L Skateboard API rodando na porta ${port}`);
});
