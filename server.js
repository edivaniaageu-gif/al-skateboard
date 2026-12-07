
const express = require('express');
const { randomUUID, randomBytes, createHmac, timingSafeEqual } = require('crypto');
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


// Integração Melhor Envio — OAuth 2.0
const ME_CALLBACK_URL = 'https://al-skateboard-api.onrender.com/api/melhor-envio/callback';

function createOAuthState() {
  const timestamp = String(Date.now());
  const nonce = randomBytes(24).toString('hex');
  const payload = timestamp + '.' + nonce;
  const signature = createHmac('sha256', process.env.MELHOR_ENVIO_CLIENT_SECRET)
    .update(payload)
    .digest('hex');
  return payload + '.' + signature;
}

function isValidOAuthState(state) {
  if (typeof state !== 'string') return false;
  const parts = state.split('.');
  if (parts.length !== 3) return false;
  const [timestamp, nonce, signature] = parts;
  if (!/^\d+$/.test(timestamp) || !/^[a-f0-9]{48}$/.test(nonce) ||
      !/^[a-f0-9]{64}$/.test(signature)) return false;
  if (Date.now() - Number(timestamp) > 10 * 60 * 1000 ||
      Number(timestamp) > Date.now() + 60 * 1000) return false;
  const expected = createHmac('sha256', process.env.MELHOR_ENVIO_CLIENT_SECRET)
    .update(timestamp + '.' + nonce)
    .digest();
  const received = Buffer.from(signature, 'hex');
  return received.length === expected.length && timingSafeEqual(received, expected);
}

async function saveMelhorEnvioTokens(tokens) {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    throw new Error('Supabase não configurado no servidor.');
  }
  const expiresIn = Number(tokens.expires_in) || 30 * 24 * 60 * 60;
  const response = await fetch(
    supabaseUrl.replace(/\/$/, '') + '/rest/v1/melhor_envio_tokens?on_conflict=id',
    {
      method: 'POST',
      headers: {
        apikey: serviceKey,
        Authorization: 'Bearer ' + serviceKey,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal'
      },
      body: JSON.stringify({
        id: 1,
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        expires_at: new Date(Date.now() + expiresIn * 1000).toISOString()
      })
    }
  );
  if (!response.ok) {
    const detail = await response.text();
    console.error('Erro ao salvar tokens Melhor Envio:', response.status, detail);
    throw new Error('Não foi possível salvar os tokens no Supabase.');
  }
}

app.get('/api/melhor-envio/autorizar', (req, res) => {
  const clientId = process.env.MELHOR_ENVIO_CLIENT_ID;
  const clientSecret = process.env.MELHOR_ENVIO_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return res.status(503).send('Configuração do Melhor Envio incompleta no servidor.');
  }
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: ME_CALLBACK_URL,
    response_type: 'code',
    state: createOAuthState(),
    scope: 'shipping-calculate'
  });
  return res.redirect('https://melhorenvio.com.br/oauth/authorize?' + params.toString());
});

app.get('/api/melhor-envio/callback', async (req, res) => {
  const { code, state, error } = req.query;
  if (error) return res.status(400).send('Autorização do Melhor Envio não concluída.');
  if (typeof code !== 'string' || !isValidOAuthState(state)) {
    return res.status(400).send('Retorno de autorização inválido ou expirado. Tente novamente.');
  }

  try {
    const tokenResponse = await fetch('https://melhorenvio.com.br/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: process.env.MELHOR_ENVIO_CLIENT_ID,
        client_secret: process.env.MELHOR_ENVIO_CLIENT_SECRET,
        redirect_uri: ME_CALLBACK_URL,
        code
      })
    });
    const tokens = await tokenResponse.json();
    if (!tokenResponse.ok || !tokens.access_token || !tokens.refresh_token) {
      console.error('Falha na troca do código OAuth Melhor Envio:', tokenResponse.status);
      return res.status(502).send('Não foi possível concluir a autorização do Melhor Envio.');
    }

    await saveMelhorEnvioTokens(tokens);
    return res.status(200).send('Melhor Envio conectado e tokens salvos com segurança. Você já pode fechar esta página.');
  } catch (err) {
    console.error('Erro na integração Melhor Envio:', err.message);
    return res.status(500).send('Não foi possível concluir a integração. Verifique os logs do servidor.');
  }
});

// Consulta e renovação dos tokens do Melhor Envio
async function getMelhorEnvioAccessToken() {
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) throw new Error('Supabase não configurado.');

  const base = supabaseUrl.replace(/\/$/, '');
  const headers = {
    apikey: serviceKey,
    Authorization: 'Bearer ' + serviceKey,
    Accept: 'application/json'
  };
  const storedResponse = await fetch(
    base + '/rest/v1/melhor_envio_tokens?id=eq.1&select=access_token,refresh_token,expires_at',
    { headers }
  );
  if (!storedResponse.ok) throw new Error('Não foi possível consultar a conexão do Melhor Envio.');
  const rows = await storedResponse.json();
  const stored = rows[0];
  if (!stored?.access_token || !stored?.refresh_token) {
    throw new Error('Melhor Envio ainda não está conectado. Autorize novamente a integração.');
  }

  if (stored.expires_at && Date.now() < new Date(stored.expires_at).getTime() - 5 * 60 * 1000) {
    return stored.access_token;
  }

  const refreshResponse = await fetch('https://melhorenvio.com.br/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      client_id: process.env.MELHOR_ENVIO_CLIENT_ID,
      client_secret: process.env.MELHOR_ENVIO_CLIENT_SECRET,
      refresh_token: stored.refresh_token
    })
  });
  const refreshed = await refreshResponse.json();
  if (!refreshResponse.ok || !refreshed.access_token || !refreshed.refresh_token) {
    console.error('Falha ao renovar token Melhor Envio:', refreshResponse.status);
    throw new Error('A conexão do Melhor Envio expirou. É necessário autorizar novamente.');
  }
  await saveMelhorEnvioTokens(refreshed);
  return refreshed.access_token;
}

// Cotação de frete — somente consulta, não compra nem gera etiqueta
app.post('/api/melhor-envio/cotacao', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const postalCode = String(req.body?.postal_code || '').replace(/\D/g, '');
    const productId = String(req.body?.product_id || '1');
    const quantity = Number(req.body?.quantity || 1);
    if (!/^\d{8}$/.test(postalCode)) {
      return res.status(400).json({ error: 'Informe um CEP de destino válido com 8 números.' });
    }
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10) {
      return res.status(400).json({ error: 'Quantidade inválida.' });
    }
    const product = catalog.products.find(p => p.id === productId && p.active);
    if (!product) return res.status(400).json({ error: 'Produto inválido.' });

    // Medidas provisórias do Shape A.L Classic embalado individualmente.
    // Confirmar dimensões e peso reais da embalagem antes de usar valores comerciais.
    const packageData = productId === '1'
      ? { width: 25, height: 10, length: 85, weight: 2 }
      : null;
    if (!packageData) {
      return res.status(400).json({ error: 'As dimensões deste produto ainda não foram cadastradas.' });
    }

    const accessToken = await getMelhorEnvioAccessToken();
    const quoteResponse = await fetch('https://melhorenvio.com.br/api/v2/me/shipment/calculate', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + accessToken,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': 'A.L Skateboard (alskateboard@outlook.com)'
      },
      body: JSON.stringify({
        from: { postal_code: '08255000' },
        to: { postal_code: postalCode },
        products: [{
          id: product.id,
          ...packageData,
          insurance_value: Number(product.unit_price),
          quantity
        }],
        options: { receipt: false, own_hand: false }
      })
    });
    const quoteData = await quoteResponse.json();
    if (!quoteResponse.ok) {
      console.error('Erro na cotação Melhor Envio:', quoteResponse.status, JSON.stringify(quoteData).slice(0, 1500));
      return res.status(502).json({ error: 'O Melhor Envio não conseguiu calcular o frete. Verifique o CEP e as transportadoras habilitadas.' });
    }

    const quotations = Array.isArray(quoteData) ? quoteData : [];
    return res.json({
      origin_postal_code: '08255000',
      destination_postal_code: postalCode,
      estimated_package: packageData,
      provisional_dimensions: true,
      quotations: quotations
        .filter(item => !item.error)
        .map(item => ({
          id: item.id,
          name: item.name,
          company: item.company?.name || item.company,
          price: item.custom_price ?? item.price,
          delivery_time: item.custom_delivery_time ?? item.delivery_time,
          delivery_range: item.custom_delivery_range ?? item.delivery_range
        }))
    });
  } catch (error) {
    console.error('Erro na cotação Melhor Envio:', error.message);
    return res.status(500).json({ error: error.message || 'Erro interno ao calcular frete.' });
  }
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

    // Define entrega ou retirada. Na retirada, nenhum frete é incluído no pagamento.
    const fulfillment = req.body?.fulfillment;
    const fulfillmentType = fulfillment?.type;
    if (fulfillmentType === 'pickup') {
      // Retirada na loja física: sem cobrança de frete.
    } else if (fulfillmentType === 'delivery') {
      // Recalcula no servidor o frete selecionado para impedir alteração do preço no navegador.
      const shipping = req.body?.shipping;
      if (!shipping || !/^\\d{8}$/.test(String(shipping.postal_code || '')) || !String(shipping.service_id || '')) {
        return res.status(400).json({ error: 'Selecione uma opção de frete válida antes de pagar.' });
      }
      if (items.length !== 1 || items[0].id !== '1') {
        return res.status(400).json({ error: 'O frete automático está disponível somente para o Shape A.L Classic enviado sozinho.' });
      }
      const shippingToken = await getMelhorEnvioAccessToken();
      const shippingResponse = await fetch('https://melhorenvio.com.br/api/v2/me/shipment/calculate', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + shippingToken,
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'User-Agent': 'A.L Skateboard (alskateboard@outlook.com)'
        },
        body: JSON.stringify({
          from: { postal_code: '08255000' },
          to: { postal_code: String(shipping.postal_code) },
          products: [{
            id: '1', width: 25, height: 10, length: 85, weight: 2,
            insurance_value: Number(items[0].unit_price),
            quantity: Number(items[0].quantity)
          }],
          options: { receipt: false, own_hand: false }
        })
      });
      const shippingQuotes = await shippingResponse.json();
      if (!shippingResponse.ok || !Array.isArray(shippingQuotes)) {
        console.error('Falha ao validar frete no checkout:', shippingQuotes);
        return res.status(502).json({ error: 'Não foi possível confirmar o frete. Calcule novamente.' });
      }
      const chosenShipping = shippingQuotes.find(option =>
        !option.error && String(option.id) === String(shipping.service_id)
      );
      if (!chosenShipping) {
        return res.status(400).json({ error: 'A opção de frete não está mais disponível. Calcule novamente.' });
      }
      const shippingPrice = Number(chosenShipping.custom_price ?? chosenShipping.price);
      if (!Number.isFinite(shippingPrice) || shippingPrice < 0) {
        return res.status(502).json({ error: 'O Melhor Envio retornou um preço de frete inválido.' });
      }
      items.push({
        id: 'shipping-' + String(chosenShipping.id),
        title: 'Frete - ' + String(chosenShipping.company?.name || chosenShipping.company || '') + ' ' + String(chosenShipping.name || ''),
        quantity: 1,
        currency_id: 'BRL',
        unit_price: Number(shippingPrice.toFixed(2))
      });
    } else {
      return res.status(400).json({ error: 'Escolha receber em casa ou retirar na loja.' });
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
