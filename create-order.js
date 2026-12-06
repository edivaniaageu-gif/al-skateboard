
const catalog = require('../catalog.json');
const crypto = require('crypto');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');

  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Método não permitido.' });
  }

  const token = process.env.MP_ACCESS_TOKEN;

  if (!token) {
    return res.status(503).json({
      error: 'Integração não configurada.'
    });
  }

  try {
    const body = typeof req.body === 'string'
      ? JSON.parse(req.body)
      : (req.body || {});

    if (!Array.isArray(body.items) || body.items.length === 0) {
      return res.status(400).json({ error: 'Carrinho inválido.' });
    }

    const items = [];

    for (const entry of body.items) {
      const id = String(entry.id || '');
      const quantity = Number(entry.quantity);

      const product = catalog.products.find(
        p => String(p.id) === id && p.active === true
      );

      if (
        !product ||
        !Number.isInteger(quantity) ||
        quantity < 1 ||
        quantity > 20
      ) {
        return res.status(400).json({
          error: 'Produto ou quantidade inválida.'
        });
      }

      items.push({
        id: String(product.id),
        title: product.title,
        quantity,
        currency_id: 'BRL',
        unit_price: Number(product.unit_price)
      });
    }

    const total = items.reduce(
      (sum, item) => sum + item.unit_price * item.quantity,
      0
    );

    if (!Number.isFinite(total) || total <= 0 || total > 100000) {
      return res.status(400).json({ error: 'Valor inválido.' });
    }

    const preference = {
      items,
      external_reference: `al-skate-${Date.now()}`,
      back_urls: {
        success: 'https://edivaniaageu-gif.github.io/al-skateboard/',
        pending: 'https://edivaniaageu-gif.github.io/al-skateboard/',
        failure: 'https://edivaniaageu-gif.github.io/al-skateboard/'
      },
      auto_return: 'approved'
    };

    const mpResponse = await fetch(
      'https://api.mercadopago.com/checkout/preferences',
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'X-Idempotency-Key': crypto.randomUUID()
        },
        body: JSON.stringify(preference)
      }
    );

    const result = await mpResponse.json();

    if (!mpResponse.ok) {
      console.error('Mercado Pago error:', result);
      return res.status(502).json({
        error: 'Não foi possível criar o checkout. Verifique os logs.'
      });
    }

    if (!result.init_point) {
      console.error('Checkout sem init_point:', result);
      return res.status(502).json({
        error: 'O Mercado Pago não retornou o link de pagamento.'
      });
    }

    return res.status(200).json({
      checkout_url: result.init_point,
      preference_id: result.id
    });

  } catch (error) {
    console.error('Create checkout error:', error);

    return res.status(500).json({
      error: 'Erro interno ao preparar o pagamento.'
    });
  }
};
const catalog = require('../catalog.json');

module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Método não permitido.' });

  const token = process.env.MP_ACCESS_TOKEN;
  if (!token) return res.status(503).json({ error: 'Integração ainda não configurada: falta cadastrar MP_ACCESS_TOKEN na hospedagem.' });

  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 50) {
      return res.status(400).json({ error: 'Carrinho inválido.' });
    }

    // Preços e nomes vêm do catálogo no servidor, nunca do navegador.
    const items = [];
    for (const entry of body.items) {
      const id = String(entry.id || '');
      const quantity = Number(entry.quantity);
      const product = catalog.products.find(p => String(p.id) === id && p.active === true);
      if (!product || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
        return res.status(400).json({ error: 'Produto ou quantidade inválida. Atualize a página e tente novamente.' });
      }
      items.push({ title: product.title, quantity, unit_price: Number(product.unit_price).toFixed(2) });
    }

    const total = items.reduce((sum, item) => sum + Number(item.unit_price) * item.quantity, 0);
    if (!Number.isFinite(total) || total <= 0 || total > 100000) {
      return res.status(400).json({ error: 'Valor total do pedido inválido.' });
    }

    const idempotencyKey = crypto.randomUUID();
    const mpResponse = await fetch('https://api.mercadopago.com/v1/orders', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-Idempotency-Key': idempotencyKey
      },
      body: JSON.stringify({
        type: 'online',
        processing_mode: 'manual',
        total_amount: total.toFixed(2),
        external_reference: `al-skate-${Date.now()}`,
        description: 'Pedido A.L Skateboard',
        items: items.map(item => ({ ...item, unit_price: item.unit_price }))
      })
    });

    const result = await mpResponse.json();
    if (!mpResponse.ok) {
      console.error('Mercado Pago API error:', result);
      return res.status(502).json({ error: 'O Mercado Pago recusou a criação do checkout. Confira as credenciais e o ambiente da aplicação.' });
    }
    if (!result.checkout_url) {
      console.error('Missing checkout_url:', result);
      return res.status(502).json({ error: 'O Mercado Pago não retornou o link de pagamento.' });
    }
    return res.status(200).json({ checkout_url: result.checkout_url, order_id: result.id });
  } catch (error) {
    console.error('Create order error:', error);
    return res.status(500).json({ error: 'Erro interno ao preparar o pagamento.' });
  }
};
