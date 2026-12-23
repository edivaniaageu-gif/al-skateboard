
const express = require('express');
const multer = require('multer');
const archiver = require('archiver');
const { randomUUID, randomBytes, createHmac, timingSafeEqual } = require('crypto');
const catalog = require('./catalog.json');

const app = express();
app.use(express.json({ limit: '12mb' }));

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

const allowedOrigins = new Set(['https://edivaniaageu-gif.github.io', 'https://alskateboard.com.br', 'https://www.alskateboard.com.br']);

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.get('/', (_req, res) => {
  res.send('A.L Skateboard API online.');
});

// Estado publicado da loja, compartilhado por todos os visitantes.
const defaultStoreProducts = catalog.products.map((p,i) => ({
  id: Number(p.id), name: p.title, category: ['Skate','Roupas','Bonés','Acessórios'][i]||'Outros', price: Number(p.unit_price),
  desc: '', emoji: ['🛹','👕','🧢','⚙️'][i]||'🛹', image: ''
}));
async function readPublishedStore() {
  const url=process.env.SUPABASE_URL, key=process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return {products:defaultStoreProducts,settings:{whats:'',mp:'',announcement:'A rua é nossa passarela • Skate & Streetwear'}};
  const response=await fetch(url.replace(/\/$/,'')+'/rest/v1/store_state?id=eq.1&select=products,settings',{
    headers:{apikey:key,Authorization:'Bearer '+key,Accept:'application/json'}
  });
  if (!response.ok) throw new Error('Não foi possível consultar os dados publicados da loja.');
  const rows=await response.json(), row=rows[0];
  return row ? {products:Array.isArray(row.products)?row.products:defaultStoreProducts,settings:row.settings||{},initialized:true} :
    {products:defaultStoreProducts,settings:{whats:'',mp:'',announcement:'A rua é nossa passarela • Skate & Streetwear'},initialized:false};
}


async function decrementStockForApprovedPayment(paymentId, orderItems) {
  if (!Array.isArray(orderItems) || !orderItems.length) return;
  const store = await readPublishedStore();
  if (!store.initialized) return;
  const grouped = new Map();
  for (const item of orderItems) {
    const id = String(item.id || '');
    if (!id) continue;
    if (!grouped.has(id)) grouped.set(id, []);
    grouped.get(id).push(item);
  }
  let changed = false;
  for (const [id, items] of grouped) {
    const product = store.products.find(p => String(p.id) === id);
    if (!product) continue;
    const processed = Array.isArray(product.stockProcessedPayments) ? product.stockProcessedPayments : [];
    if (processed.includes(String(paymentId))) continue;
    for (const item of items) {
      const quantity = Number(item.quantity);
      if (!Number.isInteger(quantity) || quantity < 1) continue;
      if (Number.isInteger(product.stock)) {
        if (product.stock < quantity) console.error('Atenção: pedido aprovado acima do estoque disponível:', {paymentId, product:id});
        product.stock = Math.max(0, product.stock - quantity);
      }
    }
    product.stockProcessedPayments = [...processed, String(paymentId)].slice(-500);
    changed = true;
  }
  if (!changed) return;
  const url = String(process.env.SUPABASE_URL || '').replace(/\/$/, '');
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Supabase não configurado para atualizar o estoque.');
  const response = await fetch(url + '/rest/v1/store_state?on_conflict=id', {
    method: 'POST',
    headers: {
      apikey: key,
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal'
    },
    body: JSON.stringify({id:1, products:store.products, settings:store.settings || {}, updated_at:new Date().toISOString()})
  });
  if (!response.ok) throw new Error('Não foi possível atualizar o estoque após o pagamento aprovado: ' + (await response.text()).slice(0,300));
}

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
const SHIPPING_PACKAGE_SUGGESTIONS = {"Skate":{"weight":2,"height":15,"width":25,"length":85},"Skate completo montado":{"weight":2.8,"height":18,"width":28,"length":88},"Shape":{"weight":1.5,"height":8,"width":25,"length":85},"Lixa":{"weight":0.15,"height":3,"width":23,"length":85},"Truck":{"weight":0.8,"height":8,"width":18,"length":22},"Rodas":{"weight":0.45,"height":7,"width":12,"length":18},"Rolamentos":{"weight":0.15,"height":5,"width":10,"length":12},"Amortecedores e buchas":{"weight":0.12,"height":5,"width":9,"length":12},"Pads e elevadores":{"weight":0.12,"height":4,"width":10,"length":15},"Parafusos de base":{"weight":0.12,"height":4,"width":9,"length":12},"Porcas e arruelas":{"weight":0.08,"height":4,"width":8,"length":10},"Eixos e componentes de truck":{"weight":0.25,"height":5,"width":10,"length":15},"Pivôs e pivot cups":{"weight":0.1,"height":4,"width":8,"length":10},"Espaçadores e speed rings":{"weight":0.08,"height":4,"width":8,"length":10},"Peças para longboard":{"weight":1,"height":10,"width":25,"length":35},"Chaves T e Y":{"weight":0.25,"height":5,"width":12,"length":18},"Ferramentas e chaves":{"weight":0.3,"height":5,"width":12,"length":20},"Ferragens e parafusos diversos":{"weight":0.15,"height":4,"width":9,"length":12},"Lubrificantes e manutenção":{"weight":0.2,"height":7,"width":10,"length":14},"Acessórios de montagem":{"weight":0.2,"height":5,"width":10,"length":15},"Capacetes":{"weight":0.65,"height":23,"width":25,"length":28},"Joelheiras":{"weight":0.45,"height":12,"width":22,"length":28},"Cotoveleiras":{"weight":0.3,"height":10,"width":18,"length":24},"Munhequeiras e protetores":{"weight":0.25,"height":8,"width":16,"length":22},"Kits de proteção":{"weight":1,"height":18,"width":25,"length":30},"Roupas":{"weight":0.4,"height":6,"width":26,"length":36},"Camisetas":{"weight":0.3,"height":5,"width":24,"length":32},"Moletons e jaquetas":{"weight":0.75,"height":10,"width":30,"length":38},"Calças e bermudas":{"weight":0.55,"height":8,"width":28,"length":36},"Meias":{"weight":0.15,"height":4,"width":15,"length":20},"Calçados":{"weight":1.3,"height":16,"width":27,"length":36},"Tênis":{"weight":1.3,"height":16,"width":27,"length":36},"Bonés":{"weight":0.4,"height":16,"width":23,"length":26},"Gorros e chapéus":{"weight":0.25,"height":10,"width":22,"length":25},"Mochilas":{"weight":0.7,"height":12,"width":30,"length":40},"Bolsas e pochetes":{"weight":0.3,"height":8,"width":20,"length":25},"Bags e capas para skate":{"weight":0.6,"height":10,"width":28,"length":90},"Acessórios":{"weight":0.35,"height":9,"width":20,"length":27},"Adesivos e patches":{"weight":0.08,"height":2,"width":12,"length":18},"Chaveiros":{"weight":0.1,"height":4,"width":8,"length":10},"Carteiras":{"weight":0.2,"height":5,"width":12,"length":16},"Óculos e acessórios pessoais":{"weight":0.2,"height":7,"width":12,"length":18},"Garrafas e utilidades":{"weight":0.45,"height":12,"width":12,"length":25},"Decoração e colecionáveis":{"weight":0.5,"height":12,"width":20,"length":25},"Outros":{"weight":0.35,"height":9,"width":20,"length":27}};
function getProductShippingPackage(product) {
  const fields = ['shippingWeight','shippingHeight','shippingWidth','shippingLength'];
  const values = fields.map(key => Number(product?.[key]));
  if (values.every(value => Number.isFinite(value) && value > 0)) {
    return { weight: values[0], height: values[1], width: values[2], length: values[3] };
  }
  return SHIPPING_PACKAGE_SUGGESTIONS[String(product?.category || 'Outros')] || SHIPPING_PACKAGE_SUGGESTIONS.Outros;
}

app.post('/api/melhor-envio/cotacao', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const postalCode = String(req.body?.postal_code || '').replace(/\D/g, '');
    const entries = Array.isArray(req.body?.items) ? req.body.items : [];
    if (!/^\d{8}$/.test(postalCode)) {
      return res.status(400).json({ error: 'Informe um CEP de destino válido com 8 números.' });
    }
    if (!entries.length || entries.length > 50) {
      return res.status(400).json({ error: 'Adicione produtos à sacola para calcular o frete.' });
    }
    const store = await readPublishedStore();
    const shippingProducts = [];
    for (const entry of entries) {
      const id = String(entry.id || '');
      const quantity = Number(entry.quantity);
      if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
        return res.status(400).json({ error: 'Quantidade inválida.' });
      }
      const product = store.products.find(item => String(item.id) === id && Number(item.price) > 0);
      if (!product) return res.status(400).json({ error: 'Um dos produtos da sacola não foi encontrado.' });
      const packageData = getProductShippingPackage(product);
      shippingProducts.push({
        id,
        ...packageData,
        insurance_value: Number(product.price),
        quantity
      });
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
        products: shippingProducts,
        options: { receipt: false, own_hand: false }
      })
    });
    const quoteData = await quoteResponse.json();
    if (!quoteResponse.ok) {
      console.error('Erro na cotação Melhor Envio:', quoteResponse.status, JSON.stringify(quoteData).slice(0, 1500));
      return res.status(502).json({ error: 'O Melhor Envio não conseguiu calcular o frete. Confira o CEP e as medidas dos produtos.' });
    }
    const quotations = Array.isArray(quoteData) ? quoteData : [];
    return res.json({
      origin_postal_code: '08255000',
      destination_postal_code: postalCode,
      estimated_packages: shippingProducts.map(({id,width,height,length,weight,quantity}) => ({id,width,height,length,weight,quantity})),
      quotations: quotations.filter(item => !item.error).map(item => ({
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
    const orderItems = [];

    for (const entry of entries) {
      const id = String(entry.id || '');
      const quantity = Number(entry.quantity);
      const publishedStore = await readPublishedStore();
      const storedProduct = publishedStore.products.find(p => String(p.id) === id && Number(p.price) > 0) || null;
      const product = storedProduct ? {id, title:storedProduct.name, unit_price:Number(storedProduct.price), active:true} : null;

      if (!product || !Number.isInteger(quantity) || quantity < 1 || quantity > 20) {
        return res.status(400).json({ error: 'Produto ou quantidade inválida.' });
      }

      if (Number.isInteger(storedProduct.stock) && storedProduct.stock < quantity) {
        return res.status(409).json({ error: 'Estoque insuficiente. Atualize a sacola e tente novamente.' });
      }
      items.push({ id: product.id, title: product.title, quantity, currency_id: 'BRL', unit_price: product.unit_price });
      orderItems.push({ id: product.id, name: product.title, quantity, unit_price: product.unit_price });
    }

    // Define entrega ou retirada. Na retirada, nenhum frete é incluído no pagamento.
    const fulfillment = req.body?.fulfillment;
    const fulfillmentType = fulfillment?.type;
    const customer = req.body?.customer || {};
    const customerName = String(customer.name || '').trim();
    const customerPhone = String(customer.phone || '').trim();
    const customerPhoneDigits = customerPhone.replace(/\D/g, '');
    const customerEmail = String(customer.email || '').trim();
    if (customerName.split(/\s+/).filter(Boolean).length < 2 || (customerPhoneDigits.length !== 10 && customerPhoneDigits.length !== 11) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
      return res.status(400).json({ error: 'Informe nome completo, telefone com DDD e e-mail válido.' });
    }
    if (fulfillmentType === 'pickup') {
      // Retirada na loja física: sem cobrança de frete.
    } else if (fulfillmentType === 'delivery') {
      const address = fulfillment.address || {};
      const addressCep = String(address.postal_code || '').replace(/\D/g, '');
      if (addressCep.length !== 8 || addressCep !== String(req.body?.shipping?.postal_code || '').replace(/\D/g, '') || !address.street_type || !String(address.street || '').trim() || !String(address.number || '').trim() || !String(address.neighborhood || '').trim() || !String(address.city || '').trim() || !/^[A-Z]{2}$/.test(String(address.state || ''))) {
        return res.status(400).json({ error: 'Informe o endereço completo e confira o CEP.' });
      }
      // Recalcula no servidor o frete selecionado usando os dados oficiais de cada produto.
      const shipping = req.body?.shipping;
      if (!shipping || !/^\d{8}$/.test(String(shipping.postal_code || '')) || !String(shipping.service_id || '')) {
        return res.status(400).json({ error: 'Selecione uma opção de frete válida antes de pagar.' });
      }
      const shippingStore = await readPublishedStore();
      const shippingProducts = [];
      for (const item of orderItems) {
        const storedProduct = shippingStore.products.find(product => String(product.id) === String(item.id));
        if (!storedProduct) return res.status(400).json({ error: 'Não foi possível localizar um produto para confirmar o frete.' });
        const packageData = getProductShippingPackage(storedProduct);
        shippingProducts.push({
          id: String(item.id),
          ...packageData,
          insurance_value: Number(item.unit_price),
          quantity: Number(item.quantity)
        });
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
          products: shippingProducts,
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

    const orderCode = String(Number(BigInt('0x' + randomBytes(6).toString('hex')) % 1000000000000n)).padStart(12, '0');
    const externalReference = `al-skate-${Date.now()}-${orderCode}`;
    const customerDetails = { name: customerName.slice(0,160), phone: customerPhone.slice(0,30), email: customerEmail.slice(0,180) };
    const fulfillmentDetails = fulfillmentType === 'pickup'
      ? { type: 'pickup', label: 'Retirada na loja física', address: 'Av. Nagib Farah Maluf, 489 - Cj Residencial José Bonifácio - São Paulo - SP - CEP 08255-000', customer: customerDetails }
      : { type: 'delivery', label: 'Entrega pelo Melhor Envio', postal_code: String(req.body.shipping.postal_code), service_id: String(req.body.shipping.service_id), service_name: String(req.body.shipping.service_name || ''), customer: customerDetails, address: { postal_code: String(req.body.fulfillment.address.postal_code), street_type: String(req.body.fulfillment.address.street_type).slice(0,30), street: String(req.body.fulfillment.address.street).slice(0,120), number: String(req.body.fulfillment.address.number).slice(0,20), complement: String(req.body.fulfillment.address.complement || '').slice(0,100), neighborhood: String(req.body.fulfillment.address.neighborhood).slice(0,80), city: String(req.body.fulfillment.address.city).slice(0,80), state: String(req.body.fulfillment.address.state).slice(0,2) } };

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
          external_reference: externalReference,
          metadata: { al_order: { items: orderItems, fulfillment: fulfillmentDetails } },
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
      order_id: result.id,
      order_code: orderCode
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

    const previousRows = await galleryDb('orders?payment_id=eq.' + encodeURIComponent(String(payment.id)) + '&select=payment_id,status,external_reference,payer_email,payer_name,fulfillment_details&limit=1');
    const previousOrder = previousRows[0] || null;
    const orderDetails = payment.metadata?.al_order || {};
    const fulfillment = orderDetails.fulfillment || {};
    const payerName = [payment.payer?.first_name, payment.payer?.last_name].filter(Boolean).join(' ').slice(0,160);
    if (String(payment.status) === 'approved' && String(previousOrder?.status || '') !== 'approved') {
      await decrementStockForApprovedPayment(String(payment.id), Array.isArray(orderDetails.items) ? orderDetails.items : []);
    }
    await upsertOrder({
      payment_id: String(payment.id), external_reference: String(payment.external_reference || ''),
      status: String(payment.status || 'unknown'), status_detail: String(payment.status_detail || '').slice(0,120),
      amount: Number(payment.transaction_amount || 0), currency: String(payment.currency_id || 'BRL'),
      payer_name: String(fulfillment.customer?.name || payerName).slice(0,160), payer_email: String(fulfillment.customer?.email || payment.payer?.email || '').slice(0,180),
      fulfillment_type: fulfillment.type || 'not_informed', delivery_option: fulfillment.label || '',
      destination_postal_code: fulfillment.postal_code || '',
      items: Array.isArray(orderDetails.items) ? orderDetails.items : [], fulfillment_details: fulfillment
    });
    const currentOrder = {
      payment_id: String(payment.id), external_reference: String(payment.external_reference || ''),
      status: String(payment.status || 'unknown'), payer_name: String(fulfillment.customer?.name || payerName),
      payer_email: String(fulfillment.customer?.email || payment.payer?.email || ''),
      fulfillment_details: fulfillment
    };
    if (!previousOrder || String(previousOrder.status) !== currentOrder.status) {
      const emailTitle = currentOrder.status === 'approved' ? 'Pagamento aprovado' :
        currentOrder.status === 'pending' ? 'Pedido recebido — aguardando pagamento' :
        currentOrder.status === 'rejected' ? 'Pagamento não aprovado' :
        currentOrder.status === 'refunded' ? 'Pagamento reembolsado' : 'Atualização do pedido';
      const emailMessage = currentOrder.status === 'approved' ? 'Seu pagamento foi aprovado. Estamos preparando seu pedido.' :
        currentOrder.status === 'pending' ? 'Recebemos seu pedido e estamos aguardando a confirmação do pagamento.' :
        currentOrder.status === 'rejected' ? 'O pagamento não foi aprovado. Consulte as opções disponíveis no Mercado Pago.' :
        currentOrder.status === 'refunded' ? 'O pagamento deste pedido foi reembolsado.' : 'O status do pagamento do seu pedido foi atualizado.';
      await sendOrderStatusEmail(currentOrder, emailTitle, emailMessage);
    }
    console.log('Pedido atualizado pelo Mercado Pago:', { payment_id: payment.id, status: payment.status, external_reference: payment.external_reference, fulfillment: fulfillment.label || 'não informado' });
    return res.status(200).send('Notificação recebida e pedido atualizado.');

  } catch (error) {
    console.error('Erro no webhook:', error);
    return res.status(500).send('Erro interno.');
  }
});


 
// Pedidos recebidos — persistência no Supabase (idempotente por payment_id)

async function sendOrderStatusEmail(order, title, message, tracking = {}) {
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.ORDER_EMAIL_FROM;
  const customer = order.fulfillment_details?.customer || {};
  const to = String(customer.email || order.payer_email || '').trim();
  if (!apiKey || !from || !to) {
    console.log('E-mail de status não enviado: configure RESEND_API_KEY e ORDER_EMAIL_FROM.');
    return false;
  }
  const orderCode = String(order.external_reference || '').slice(-12);
  const safe = value => String(value || '').replace(/[&<>"]/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[ch]));
  const trackingHtml = tracking.code || tracking.url
    ? '<p><b>Rastreamento:</b> ' + safe(tracking.code || '') + (tracking.url ? ' — <a href="' + safe(tracking.url) + '">Acompanhar entrega</a>' : '') + '</p>'
    : '';
  const html = '<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#222"><h2>A.L Skateboard</h2><h3>' + safe(title) + '</h3><p>Olá, ' + safe(customer.name || order.payer_name || 'cliente') + '!</p><p>' + safe(message) + '</p><p><b>Pedido:</b> ' + safe(orderCode) + '</p>' + trackingHtml + '<p>Obrigado por comprar na A.L Skateboard.</p></div>';
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from, to: [to], subject: title + ' — Pedido ' + orderCode, html })
  });
  if (!response.ok) {
    const detail = await response.text();
    console.error('Falha ao enviar e-mail de pedido:', response.status, detail.slice(0,300));
    return false;
  }
  return true;
}

async function upsertOrder(order) {
  const response = await fetch(process.env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/orders?on_conflict=payment_id', {
    method: 'POST',
    headers: {
      apikey: process.env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: 'Bearer ' + process.env.SUPABASE_SERVICE_ROLE_KEY,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=minimal'
    },
    body: JSON.stringify({ ...order, updated_at: new Date().toISOString() })
  });
  if (!response.ok) {
    const detail = await response.text();
    console.error('Falha ao salvar pedido no Supabase:', response.status, detail.slice(0,500));
    throw new Error('Não foi possível registrar o pedido no banco de dados.');
  }
}

// Galeria de fotos — Supabase Storage privado + aprovação administrativa
const galleryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 }
});
const galleryBucket = 'customer-photos';

function galleryConfig() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Galeria ainda não configurada no servidor.');
  return { url: url.replace(/\/$/, ''), key };
}
function galleryHeaders(extra = {}) {
  const { key } = galleryConfig();
  return { apikey: key, Authorization: 'Bearer ' + key, ...extra };
}
function validGalleryImage(file) {
  const b = file.buffer;
  return (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) ||
    (b.length > 8 && b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) ||
    (b.length > 12 && b.toString('ascii',0,4) === 'RIFF' && b.toString('ascii',8,12) === 'WEBP');
}
function galleryExt(file) {
  const b=file.buffer;
  if (b[0]===0xff && b[1]===0xd8) return 'jpg';
  if (b[0]===137) return 'png';
  return 'webp';
}
async function galleryDb(path, options = {}) {
  const { url } = galleryConfig();
  const response = await fetch(url + '/rest/v1/' + path, {
    ...options,
    headers: galleryHeaders({ 'Content-Type':'application/json', ...options.headers })
  });
  const body = await response.text();
  if (!response.ok) throw new Error('Falha no banco da galeria: ' + body.slice(0,300));
  return body ? JSON.parse(body) : [];
}
async function galleryUploadObject(file, source) {
  const { url } = galleryConfig();
  const objectPath = source + '/' + randomUUID() + '.' + galleryExt(file);
  const response = await fetch(url + '/storage/v1/object/' + galleryBucket + '/' + objectPath, {
    method:'POST',
    headers:galleryHeaders({'Content-Type': file.mimetype, 'x-upsert':'false'}),
    body:file.buffer
  });
  if (!response.ok) throw new Error('Não foi possível armazenar a foto.');
  return objectPath;
}
async function gallerySignedUrl(path) {
  const { url } = galleryConfig();
  const response = await fetch(url + '/storage/v1/object/sign/' + galleryBucket + '/' + path, {
    method:'POST',
    headers:galleryHeaders({'Content-Type':'application/json'}),
    body:JSON.stringify({expiresIn:3600})
  });
  if (!response.ok) throw new Error('Não foi possível preparar a foto para exibição.');
  const data=await response.json();
  const signedPath=String(data.signedURL||'');
  if(signedPath.startsWith('http')) return signedPath;
  if(signedPath.startsWith('/storage/v1/')) return url + signedPath;
  if(signedPath.startsWith('/')) return url + '/storage/v1' + signedPath;
  return url + '/storage/v1/' + signedPath;
}
function galleryToken(payload) {
  const secret=process.env.GALLERY_ADMIN_PASSWORD;
  return createHmac('sha256',secret).update(payload).digest('hex');
}
function galleryAdmin(req,res,next) {
  try {
    const token=String(req.headers.authorization||'').replace(/^Bearer\s+/i,'');
    const [expires,nonce,signature]=token.split('.');
    const payload=expires+'.'+nonce;
    const expected=galleryToken(payload);
    const a=Buffer.from(signature||'');
    const b=Buffer.from(expected);
    if (!process.env.GALLERY_ADMIN_PASSWORD || !expires || Number(expires)<Date.now() || Number(expires)>Date.now()+13*60*60*1000 || !nonce || a.length!==b.length || !timingSafeEqual(a,b)) {
      return res.status(401).json({error:'Acesso administrativo expirado. Entre novamente.'});
    }
    next();
  } catch (_) { return res.status(401).json({error:'Acesso administrativo não autorizado.'}); }
}

app.get('/api/store', async (_req,res) => {
  try {
    res.setHeader('Cache-Control','no-store');
    const store=await readPublishedStore();
    const products=store.products.map(({stockProcessedPayments,...product})=>product);
    res.json({...store,products});
  } catch(error) { console.error('Loja publicada:',error.message); res.status(503).json({error:'Não foi possível carregar a loja.'}); }
});
app.put('/api/store', galleryAdmin, async (req,res) => {
  try {
    const products=Array.isArray(req.body?.products)?req.body.products:null;
    const settings=req.body?.settings && typeof req.body.settings==='object'?req.body.settings:null;
    if(!products || products.length>100 || !settings) return res.status(400).json({error:'Dados da loja inválidos.'});
    const existingStore=await readPublishedStore();
    const clean=products.map(p=>({
      id:Number(p.id), name:String(p.name||'').trim().slice(0,100),
      category:String(p.category||'Outros').trim().slice(0,50),
      brand:String(p.brand||'').trim().slice(0,80),
      brandLogo:String(p.brandLogo||''),
      price:Number(p.price), desc:String(p.desc||'').slice(0,500),
      emoji:String(p.emoji||'🛹').slice(0,8), image:String(p.image||''),
      images:Array.isArray(p.images)?p.images.slice(0,3).map(img=>String(img||'')):[String(p.image||'')].filter(Boolean),
      sizes:[],
      colors:[],
      variantStock:[],
      stockProcessedPayments:(()=>{const previous=existingStore.products.find(item=>String(item.id)===String(p.id));return Array.isArray(previous?.stockProcessedPayments)?previous.stockProcessedPayments:[];})(),
      stock:Number.isInteger(Number(p.stock))&&Number(p.stock)>=0?Number(p.stock):null,
      shippingWeight:Number.isFinite(Number(p.shippingWeight))&&Number(p.shippingWeight)>0?Number(p.shippingWeight):null,
      shippingHeight:Number.isFinite(Number(p.shippingHeight))&&Number(p.shippingHeight)>0?Number(p.shippingHeight):null,
      shippingWidth:Number.isFinite(Number(p.shippingWidth))&&Number(p.shippingWidth)>0?Number(p.shippingWidth):null,
      shippingLength:Number.isFinite(Number(p.shippingLength))&&Number(p.shippingLength)>0?Number(p.shippingLength):null
    }));
    if(clean.some(p=>!Number.isFinite(p.id)||!p.name||!Number.isFinite(p.price)||p.price<=0||p.image.length>2200000||p.images.some(img=>img.length>2200000)||p.brandLogo.length>3000000||(p.images.reduce((n,img)=>n+img.length,0)+p.brandLogo.length)>10500000))
      return res.status(400).json({error:'Confira os nomes, preços e imagens dos produtos.'});
    const allowedPageTextKeys=["heroEyebrow","heroTitle","heroDescription","heroButton","productsEyebrow","productsTitle","productsDescription","aboutEyebrow","aboutTitle","aboutDescription","storeEyebrow","storeTitle","storeDescription","storeButton","galleryEyebrow","galleryTitle","galleryDescription","galleryFormTitle","footerTagline","footerCopyright"];
    const incomingPageTexts=settings.pageTexts&&typeof settings.pageTexts==='object'?settings.pageTexts:{};
    const safePageTexts={};
    for(const textKey of allowedPageTextKeys){safePageTexts[textKey]=String(incomingPageTexts[textKey]??'').slice(0,1500);}
    const safeSettings={whats:String(settings.whats||'').slice(0,30),mp:String(settings.mp||'').slice(0,500),announcement:String(settings.announcement||'').slice(0,180),pageTexts:safePageTexts};
    const {url}=galleryConfig();
    const response=await fetch(url+'/rest/v1/store_state?on_conflict=id',{
      method:'POST',
      headers:galleryHeaders({'Content-Type':'application/json',Prefer:'resolution=merge-duplicates,return=minimal'}),
      body:JSON.stringify({id:1,products:clean,settings:safeSettings,updated_at:new Date().toISOString()})
    });
    if(!response.ok){const detail=await response.text();console.error('Salvar loja Supabase:',response.status,detail);throw new Error('Banco da loja ainda não está preparado.');}
    res.json({message:'Alterações publicadas para todos os clientes.'});
  } catch(error) { console.error('Salvar loja:',error.message); res.status(503).json({error:error.message||'Não foi possível publicar as alterações.'}); }
});

app.get('/api/gallery', async (_req,res) => {
  try {
    const rows=await galleryDb('customer_photos?select=id,name,caption,image_path,created_at&status=eq.approved&order=created_at.desc');
    const photos=await Promise.all(rows.map(async p=>({id:p.id,name:p.name,caption:p.caption,created_at:p.created_at,image_url:await gallerySignedUrl(p.image_path)})));
    res.json({photos});
  } catch(error) { console.error('Galeria pública:',error); res.status(503).json({error:'Galeria temporariamente indisponível.'}); }
});

app.post('/api/gallery/submit', galleryUpload.single('photo'), async (req,res) => {
  let objectPath;
  try {
    const name=String(req.body.name||'').trim().slice(0,60);
    const caption=String(req.body.caption||'').trim().slice(0,240);
    if (!name || !req.file || req.body.consent!=='true') return res.status(400).json({error:'Informe seu nome, envie uma foto e autorize sua publicação.'});
    if (!validGalleryImage(req.file)) return res.status(400).json({error:'Envie uma imagem JPG, PNG ou WebP válida.'});
    objectPath=await galleryUploadObject(req.file,'pending');
    await galleryDb('customer_photos',{method:'POST',headers:{Prefer:'return=minimal'},body:JSON.stringify({name,caption,image_path:objectPath,status:'pending',source:'customer',consent:true})});
    res.status(201).json({message:'Foto enviada! Ela aparecerá na galeria depois da aprovação da loja.'});
  } catch(error) {
    if(objectPath) { try { const {url}=galleryConfig(); await fetch(url+'/storage/v1/object/'+galleryBucket+'/'+objectPath,{method:'DELETE',headers:galleryHeaders()}); } catch(_){} }
    console.error('Envio de foto:',error); res.status(503).json({error:'Não foi possível enviar a foto agora. Tente novamente mais tarde.'});
  }
});

app.post('/api/gallery/admin/login',(req,res)=>{
  const configured=process.env.GALLERY_ADMIN_PASSWORD;
  const supplied=String(req.body?.password||'');
  if(!configured) return res.status(503).json({error:'Defina GALLERY_ADMIN_PASSWORD nas variáveis do servidor.'});
  const a=Buffer.from(supplied), b=Buffer.from(configured);
  if(a.length!==b.length || !timingSafeEqual(a,b)) return res.status(401).json({error:'Senha incorreta.'});
  const expires=String(Date.now()+12*60*60*1000);
  const nonce=randomUUID();
  const payload=expires+'.'+nonce;
  res.json({token:payload+'.'+galleryToken(payload)});
});

const orderLookupAttempts = new Map();
app.post('/api/orders/lookup', async (req,res) => {
  res.setHeader('Cache-Control','no-store');
  try {
    const email=String(req.body?.email||'').trim().toLowerCase();
    const orderCode=String(req.body?.order_code||'').trim().toUpperCase().replace(/[^A-Z0-9]/g,'');
    if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{12}$/.test(orderCode))
      return res.status(400).json({error:'Informe um e-mail válido e o número do pedido com 12 dígitos.'});
    const ip=String(req.headers['x-forwarded-for']||req.socket.remoteAddress||'').split(',')[0].trim();
    const now=Date.now(), recent=(orderLookupAttempts.get(ip)||[]).filter(t=>now-t<10*60*1000);
    if(recent.length>=12) return res.status(429).json({error:'Muitas tentativas. Aguarde alguns minutos e tente novamente.'});
    recent.push(now);orderLookupAttempts.set(ip,recent);
    const rows=await galleryDb('orders?select=external_reference,status,amount,currency,fulfillment_type,delivery_option,items,fulfillment_details,created_at,payer_email&order=created_at.desc&limit=100');
    const orders=rows.filter(o=>{
      const savedEmail=String(o.fulfillment_details?.customer?.email||o.payer_email||'').trim().toLowerCase();
      const savedReference=String(o.external_reference||'');
      const savedCode=savedReference.slice(-12).replace(/\D/g,'').slice(-12).padStart(12,'0');
      return savedEmail===email && savedCode===orderCode;
    }).map(o=>({
      order_code:String(o.external_reference||'').slice(-12).replace(/\D/g,'').slice(-12).padStart(12,'0'),
      status:String(o.status||'unknown'),
      amount:Number(o.amount||0),
      currency:String(o.currency||'BRL'),
      fulfillment_type:String(o.fulfillment_type||'not_informed'),
      fulfillment_status:String(o.fulfillment_details?.fulfillment_status||''),
      tracking_code:String(o.fulfillment_details?.tracking_code||''),
      tracking_url:String(o.fulfillment_details?.tracking_url||''),
      delivery_option:String(o.delivery_option||''),
      items:Array.isArray(o.items)?o.items:[],
      created_at:o.created_at||null
    }));
    return res.json({orders});
  } catch(error) {
    console.error('Consulta pública de pedidos:',error.message);
    return res.status(503).json({error:'Não foi possível consultar os pedidos agora. Tente novamente mais tarde.'});
  }
});

app.get('/api/orders/admin', galleryAdmin, async (_req,res) => {
  try {
    res.setHeader('Cache-Control','no-store');
    const orders = await galleryDb('orders?select=id,payment_id,external_reference,status,status_detail,amount,currency,payer_name,payer_email,fulfillment_type,delivery_option,destination_postal_code,items,fulfillment_details,created_at,updated_at&order=created_at.desc&limit=100');
    res.json({ orders });
  } catch (error) {
    console.error('Consulta de pedidos:', error.message);
    res.status(503).json({ error: 'Não foi possível carregar os pedidos. Verifique se a tabela de pedidos foi criada no Supabase.' });
  }
});

app.post('/api/orders/admin/update-fulfillment', galleryAdmin, async (req,res) => {
  try {
    const paymentId = String(req.body?.payment_id || '').trim();
    const nextStatus = String(req.body?.fulfillment_status || '').trim();
    const trackingCode = String(req.body?.tracking_code || '').trim().slice(0,80);
    const trackingUrl = String(req.body?.tracking_url || '').trim().slice(0,500);
    if (!paymentId || !paymentId.split('').every(ch => ch >= '0' && ch <= '9') || !['ready_for_pickup','shipped'].includes(nextStatus)) {
      return res.status(400).json({error:'Dados de atualização inválidos.'});
    }
    if (nextStatus === 'shipped' && (!trackingCode || !trackingUrl.toLowerCase().startsWith('https://'))) {
      return res.status(400).json({error:'Informe o código e o link de rastreamento.'});
    }
    const rows = await galleryDb('orders?payment_id=eq.' + encodeURIComponent(paymentId) + '&select=payment_id,status,external_reference,payer_email,payer_name,fulfillment_type,fulfillment_details&limit=1');
    const order = rows[0];
    if (!order) return res.status(404).json({error:'Pedido não encontrado.'});
    if (nextStatus === 'ready_for_pickup' && order.fulfillment_type !== 'pickup') return res.status(400).json({error:'Este pedido não é de retirada na loja.'});
    if (nextStatus === 'shipped' && order.fulfillment_type !== 'delivery') return res.status(400).json({error:'Este pedido não é de entrega.'});
    if (order.status !== 'approved') return res.status(400).json({error:'O pagamento precisa estar aprovado antes desta atualização.'});
    if (order.fulfillment_details?.fulfillment_status === nextStatus &&
        String(order.fulfillment_details?.tracking_code || '') === trackingCode &&
        String(order.fulfillment_details?.tracking_url || '') === trackingUrl) {
      return res.json({message:'Este status já está atualizado.',email_sent:false});
    }
    const details = {...(order.fulfillment_details || {}), fulfillment_status:nextStatus,
      tracking_code:nextStatus === 'shipped' ? trackingCode : '',
      tracking_url:nextStatus === 'shipped' ? trackingUrl : ''};
    const updated = await galleryDb('orders?payment_id=eq.' + encodeURIComponent(paymentId), {
      method:'PATCH', headers:{Prefer:'return=representation'}, body:JSON.stringify({fulfillment_details:details,updated_at:new Date().toISOString()})
    });
    const saved = {...order,fulfillment_details:details};
    const title = nextStatus === 'ready_for_pickup' ? 'Pedido disponível para retirada' : 'Pedido enviado';
    const message = nextStatus === 'ready_for_pickup'
      ? 'Seu pedido está pronto! Você já pode retirá-lo na loja física.'
      : 'Seu pedido foi despachado. Use o código e o link abaixo para acompanhar a entrega.';
    const sent = await sendOrderStatusEmail(saved,title,message,{code:trackingCode,url:trackingUrl});
    return res.json({message:sent?'Status atualizado e e-mail enviado.':'Status atualizado. O e-mail ainda depende da configuração do serviço de envio.',order:updated[0]||saved,email_sent:sent});
  } catch(error) {
    console.error('Atualização de entrega:',error.message);
    return res.status(503).json({error:'Não foi possível atualizar o pedido.'});
  }
});

app.get('/api/gallery/admin/pending',galleryAdmin,async (_req,res)=>{
  try {
    const rows=await galleryDb('customer_photos?select=id,name,caption,image_path,status,source,created_at&status=eq.pending&order=created_at.asc');
    const photos=await Promise.all(rows.map(async p=>({...p,image_url:await gallerySignedUrl(p.image_path)})));
    res.json({photos});
  } catch(error) { console.error('Painel da galeria:',error); res.status(503).json({error:'Não foi possível carregar as fotos.'}); }
});

app.get('/api/gallery/admin/download-approved',galleryAdmin,async (_req,res)=>{
  try {
    const rows=await galleryDb('customer_photos?select=id,name,image_path&status=eq.approved&order=created_at.desc');
    if(!rows.length) return res.status(404).json({error:'Ainda não há fotos aprovadas para baixar.'});
    const {url}=galleryConfig();
    const archive=archiver('zip',{zlib:{level:6}});
    res.setHeader('Content-Type','application/zip');
    res.setHeader('Content-Disposition','attachment; filename="fotos-aprovadas-al-skateboard.zip"');
    archive.on('error',error=>{console.error('Compactar fotos aprovadas:',error);res.destroy(error);});
    archive.pipe(res);
    for(let i=0;i<rows.length;i++){
      const photo=rows[i];
      const storage=await fetch(url+'/storage/v1/object/authenticated/'+galleryBucket+'/'+photo.image_path,{headers:galleryHeaders()});
      if(!storage.ok) throw new Error('Não foi possível baixar uma das fotos aprovadas.');
      const bytes=Buffer.from(await storage.arrayBuffer());
      const ext=(String(photo.image_path).split('.').pop()||'jpg').replace(/[^a-z0-9]/gi,'').toLowerCase();
      const safeName=String(photo.name||'foto').normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9_-]+/gi,'-').replace(/^-+|-+$/g,'').slice(0,40)||'foto';
      archive.append(bytes,{name:String(i+1).padStart(3,'0')+'-'+safeName+'.'+ext});
    }
    await archive.finalize();
  } catch(error) {
    console.error('Baixar fotos aprovadas:',error);
    if(!res.headersSent) res.status(503).json({error:error.message||'Não foi possível preparar o arquivo ZIP.'});
    else res.destroy(error);
  }
});

app.get('/api/gallery/admin/published',galleryAdmin,async (_req,res)=>{
  try {
    const rows=await galleryDb('customer_photos?select=id,name,caption,image_path,status,source,created_at&status=eq.approved&order=created_at.desc');
    const photos=await Promise.all(rows.map(async p=>({...p,image_url:await gallerySignedUrl(p.image_path)})));
    res.json({photos});
  } catch(error) { console.error('Fotos publicadas:',error); res.status(503).json({error:'Não foi possível carregar as fotos publicadas.'}); }
});

app.post('/api/gallery/admin/delete/:id',galleryAdmin,async (req,res)=>{
  try {
    const id=String(req.params.id||'');
    if(!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({error:'Foto inválida.'});
    const rows=await galleryDb('customer_photos?id=eq.'+encodeURIComponent(id)+'&select=id,image_path,status');
    const photo=rows[0];
    if(!photo || photo.status!=='approved') return res.status(404).json({error:'Foto publicada não encontrada.'});
    const {url}=galleryConfig();
    const storageResponse=await fetch(url+'/storage/v1/object/'+galleryBucket+'/'+photo.image_path,{
      method:'DELETE',headers:galleryHeaders()
    });
    if(!storageResponse.ok && storageResponse.status!==404) {
      const detail=await storageResponse.text();
      console.error('Excluir arquivo da galeria:',storageResponse.status,detail.slice(0,300));
      throw new Error('Não foi possível excluir o arquivo da foto.');
    }
    await galleryDb('customer_photos?id=eq.'+encodeURIComponent(id),{
      method:'DELETE',headers:{Prefer:'return=minimal'}
    });
    res.json({message:'Foto excluída da galeria.'});
  } catch(error) { console.error('Excluir foto publicada:',error); res.status(503).json({error:error.message||'Não foi possível excluir a foto.'}); }
});

app.post('/api/gallery/admin/review/:id',galleryAdmin,async (req,res)=>{
  try {
    if(!/^[0-9a-f-]{36}$/i.test(req.params.id) || !['approved','rejected'].includes(req.body?.status)) return res.status(400).json({error:'Solicitação inválida.'});
    await galleryDb('customer_photos?id=eq.'+encodeURIComponent(req.params.id),{method:'PATCH',headers:{Prefer:'return=minimal'},body:JSON.stringify({status:req.body.status,reviewed_at:new Date().toISOString()})});
    res.json({message:req.body.status==='approved'?'Foto aprovada e publicada.':'Foto recusada.'});
  } catch(error) { console.error('Revisão de foto:',error); res.status(503).json({error:'Não foi possível atualizar a foto.'}); }
});

app.post('/api/gallery/admin/upload',galleryAdmin,galleryUpload.single('photo'),async (req,res)=>{
  let objectPath;
  try {
    const name=String(req.body.name||'Foto da loja').trim().slice(0,60);
    const caption=String(req.body.caption||'').trim().slice(0,240);
    if(!req.file || !validGalleryImage(req.file)) return res.status(400).json({error:'Escolha uma imagem JPG, PNG ou WebP válida.'});
    objectPath=await galleryUploadObject(req.file,'owner');
    await galleryDb('customer_photos',{method:'POST',headers:{Prefer:'return=minimal'},body:JSON.stringify({name,caption,image_path:objectPath,status:'approved',source:'owner',consent:true,reviewed_at:new Date().toISOString()})});
    res.status(201).json({message:'Foto da loja publicada na galeria.'});
  } catch(error) {
    if(objectPath) { try { const {url}=galleryConfig(); await fetch(url+'/storage/v1/object/'+galleryBucket+'/'+objectPath,{method:'DELETE',headers:galleryHeaders()}); } catch(_){} }
    console.error('Foto da loja:',error); res.status(503).json({error:'Não foi possível publicar a foto.'});
  }
});

const port = process.env.PORT || 3000;

app.listen(port, () => {
  console.log(`A.L Skateboard API rodando na porta ${port}`);
});
