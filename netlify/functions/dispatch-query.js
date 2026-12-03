const https = require('https');

function xmlrpc(url, method, params) {
  return new Promise((resolve, reject) => {
    const xmlBody = `<?xml version="1.0"?><methodCall><methodName>${method}</methodName><params>${params.map(p => `<param><value>${toXml(p)}</value></param>`).join('')}</params></methodCall>`;
    const u = new URL(url);
    const options = { hostname: u.hostname, path: u.pathname, method: 'POST', headers: { 'Content-Type': 'text/xml', 'Content-Length': Buffer.byteLength(xmlBody) } };
    const req = https.request(options, res => { let data = ''; res.on('data', c => data += c); res.on('end', () => resolve(data)); });
    req.on('error', reject);
    req.write(xmlBody);
    req.end();
  });
}

function toXml(val) {
  if (val === null || val === false) return '<boolean>0</boolean>';
  if (val === true) return '<boolean>1</boolean>';
  if (typeof val === 'number') return Number.isInteger(val) ? `<int>${val}</int>` : `<double>${val}</double>`;
  if (typeof val === 'string') return `<string>${val.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}</string>`;
  if (Array.isArray(val)) return `<array><data>${val.map(v => `<value>${toXml(v)}</value>`).join('')}</data></array>`;
  if (typeof val === 'object') return `<struct>${Object.entries(val).map(([k,v]) => `<member><name>${k}</name><value>${toXml(v)}</value></member>`).join('')}</struct>`;
  return `<string>${val}</string>`;
}

function extractInts(xml) {
  return [...xml.matchAll(/<int>(.*?)<\/int>|<i4>(.*?)<\/i4>/g)].map(m => parseInt(m[1] || m[2]));
}

function extractVal(v) {
  v = v.trim();
  if (v.startsWith('<int>') || v.startsWith('<i4>')) return parseInt(v.replace(/<\/?(?:int|i4)>/g,''));
  if (v.startsWith('<double>')) return parseFloat(v.replace(/<\/?double>/g,''));
  if (v.startsWith('<boolean>')) return v.includes('>1<');
  if (v.startsWith('<string>')) return v.replace(/<\/?string>/g,'').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>');
  if (v.startsWith('<array>')) {
    const arr=[]; const r=/<value>([\s\S]*?)<\/value>/g; let m;
    while((m=r.exec(v))!==null) arr.push(extractVal(m[1]));
    return arr;
  }
  return v.replace(/<[^>]+>/g,'').replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').trim();
}

function extractArrayData(xml) {
  const results=[];
  const itemRegex=/<struct>([\s\S]*?)<\/struct>/g; let itemMatch;
  while((itemMatch=itemRegex.exec(xml))!==null) {
    const struct={};
    const memberRegex=/<member>\s*<name>(.*?)<\/name>\s*<value>([\s\S]*?)<\/value>\s*<\/member>/g; let m;
    while((m=memberRegex.exec(itemMatch[1]))!==null) struct[m[1]]=extractVal(m[2].trim());
    results.push(struct);
  }
  return results;
}

async function getUid() {
  const xml = await xmlrpc(process.env.ODOO_URL+'/xmlrpc/2/common','authenticate',
    [process.env.ODOO_DB, process.env.ODOO_USER, process.env.ODOO_API_KEY, {}]);
  const uid = extractInts(xml)[0];
  if (!uid) throw new Error('Odoo auth failed');
  return uid;
}

async function odooCall(uid, model, method, args, kwargs) {
  const xml = await xmlrpc(process.env.ODOO_URL+'/xmlrpc/2/object','execute_kw',
    [process.env.ODOO_DB, uid, process.env.ODOO_API_KEY, model, method, args, kwargs||{}]);
  if (xml.includes('<fault>')) {
    const msg = xml.match(/<name>faultString<\/name>\s*<value><string>([\s\S]*?)<\/string>/);
    throw new Error(msg ? msg[1].slice(0,300) : 'XML-RPC fault');
  }
  return extractArrayData(xml);
}

exports.handler = async function(event) {
  if (event.httpMethod !== 'POST') return { statusCode: 405, body: 'Method Not Allowed' };
  try {
    const { today } = JSON.parse(event.body || '{"today":"2026-01-01"}');
    const uid = await getUid();

    const LOC_IDS = [8,11,23,24,25,26,27,28,29,30,31,32,33,34,35,36];
    const orderFields = ['id','name','partner_id','commitment_date','delivery_status',
                         'user_id','client_order_ref','tag_ids','team_id'];

    // Step 1: fetch orders
    const [pendingOrders, startedOrders] = await Promise.all([
      odooCall(uid, 'sale.order', 'search_read',
        // No date limit — overdue not-started orders must stay visible (Overdue section)
        [[['state','=','sale'],['delivery_status','=','pending']]],
        { fields: orderFields, order: 'commitment_date asc', limit: 500 }),
      odooCall(uid, 'sale.order', 'search_read',
        // Odoo 18 has two part-shipped states: 'started' and 'partial' (Partially Delivered)
        [[['state','=','sale'],['delivery_status','in',['started','partial']]]],
        { fields: orderFields, order: 'commitment_date asc', limit: 500 }),
    ]);

    const seenIds = new Set();
    const orders = [];
    [...startedOrders, ...pendingOrders].forEach(o => {
      if (!seenIds.has(o.id)) { seenIds.add(o.id); orders.push(o); }
    });

    if (!orders.length) return {
      statusCode: 200, headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ orders: [] })
    };

    const orderIds   = orders.map(o => o.id);
    const orderNames = orders.map(o => o.name);

    // Step 2: lines + pickings in parallel
    const [lines, pickings] = await Promise.all([
      odooCall(uid, 'sale.order.line', 'search_read',
        [[['order_id','in',orderIds],['display_type','=',false],
          ['is_delivery','=',false],['product_uom_qty','>',0]]],
        { fields: ['order_id','product_id','name','product_uom_qty','qty_delivered','product_uom','route_id'], limit: 5000 }),
      odooCall(uid, 'stock.picking', 'search_read',
        [[['sale_id','in',orderIds],['state','not in',['cancel']]]],
        { fields: ['sale_id','name','state','scheduled_date','picking_type_code',
                   'carrier_id','x_studio_transport_company','note'], limit: 2000 }),
    ]);

    // Step 3: stock quant — targeted to products on these orders
    const productIds = [...new Set(lines.map(l =>
      Array.isArray(l.product_id) ? l.product_id[0] : l.product_id).filter(Boolean))];

    // Post kits (default_code ending -K) are not held in stock as kits. QOH comes from the
    // post on the kit's Bill of Materials (e.g. AVM20G-09-Z-K -> AVM20G-02-Z). If no BoM post
    // is found, fall back to stripping the -K suffix (AVM30G-02-K -> AVM30G-02).
    // Gates (any other phantom kit) — stock sits on the parts; QOH = complete sets from parts.
    const kitBaseMap = {};   // post kit product id -> { basePid, baseCode }
    const gateKitMap = {};   // gate kit product id -> { comps: [{ pid, qty }], variant }
    if (productIds.length > 0) {
      const prodRecs = await odooCall(uid, 'product.product', 'search_read',
        [[['id','in',productIds]]], { fields: ['id','default_code','product_tmpl_id'], limit: 5000 });
      const kitCodes = {};   // post kit pid -> fallback base code (-K stripped)
      const tmplToPids = {}; // template id -> [product ids]
      prodRecs.forEach(p => {
        const code = (p.default_code || '').trim();
        if (/-K$/i.test(code)) kitCodes[p.id] = code.replace(/-K$/i, '');
        const tid = Array.isArray(p.product_tmpl_id) ? p.product_tmpl_id[0] : p.product_tmpl_id;
        if (tid) { if (!tmplToPids[tid]) tmplToPids[tid] = []; tmplToPids[tid].push(p.id); }
      });

      const tmplIds = Object.keys(tmplToPids).map(Number);
      if (tmplIds.length > 0) {
        const boms = await odooCall(uid, 'mrp.bom', 'search_read',
          [[['type','=','phantom'],['product_tmpl_id','in',tmplIds]]],
          { fields: ['id','product_tmpl_id','product_id','product_qty'], limit: 1000 });
        if (boms.length > 0) {
          const bomLines = await odooCall(uid, 'mrp.bom.line', 'search_read',
            [[['bom_id','in',boms.map(b => b.id)]]],
            { fields: ['bom_id','product_id','product_qty'], limit: 5000 });
          const compsByBom = {};
          bomLines.forEach(bl => {
            const bid = Array.isArray(bl.bom_id) ? bl.bom_id[0] : bl.bom_id;
            const cpid = Array.isArray(bl.product_id) ? bl.product_id[0] : bl.product_id;
            if (!bid || !cpid) return;
            if (!compsByBom[bid]) compsByBom[bid] = [];
            compsByBom[bid].push({ pid: cpid, qty: bl.product_qty || 1,
              label: Array.isArray(bl.product_id) ? (bl.product_id[1] || '') : '' });
          });
          // Variant-specific BoM wins over a template-wide one
          const kitVariant = {};
          boms.forEach(b => {
            const tid = Array.isArray(b.product_tmpl_id) ? b.product_tmpl_id[0] : b.product_tmpl_id;
            const vid = Array.isArray(b.product_id) ? b.product_id[0] : (b.product_id || 0);
            const comps = compsByBom[b.id];
            if (!comps || !comps.length) return;
            const bomQty = b.product_qty || 1;
            (tmplToPids[tid] || []).forEach(pid => {
              if (vid && vid !== pid) return;
              if (kitCodes[pid] !== undefined) {
                // Post kit: use the post line on the BoM (name contains "Post", not a cap)
                if (!vid && kitVariant[pid]) return;
                const post = comps.find(c => /\bpost\b/i.test(c.label) && !/\bcap\b/i.test(c.label));
                if (!post) return;
                const m = post.label.match(/^\[([^\]]+)\]/);
                kitBaseMap[pid] = { basePid: post.pid, baseCode: m ? m[1] : post.label };
                kitVariant[pid] = !!vid;
                return;
              }
              if (!vid && gateKitMap[pid] && gateKitMap[pid].variant) return;
              gateKitMap[pid] = { comps: comps.map(c => ({ pid: c.pid, qty: c.qty / bomQty })), variant: !!vid };
            });
          });
        }
      }

      // Fallback for post kits with no BoM post: strip the -K suffix
      const fallbackCodes = [...new Set(Object.entries(kitCodes)
        .filter(([kitPid]) => !kitBaseMap[kitPid]).map(([, c]) => c))];
      if (fallbackCodes.length > 0) {
        const baseRecs = await odooCall(uid, 'product.product', 'search_read',
          [[['default_code','in',fallbackCodes]]], { fields: ['id','default_code'], limit: 1000 });
        const baseIdByCode = {};
        baseRecs.forEach(b => { baseIdByCode[(b.default_code||'').trim()] = b.id; });
        Object.entries(kitCodes).forEach(([kitPid, baseCode]) => {
          if (!kitBaseMap[kitPid] && baseIdByCode[baseCode]) kitBaseMap[kitPid] = { basePid: baseIdByCode[baseCode], baseCode };
        });
      }
    }
    const basePids = Object.values(kitBaseMap).map(k => k.basePid);
    const compPids = [];
    Object.values(gateKitMap).forEach(g => g.comps.forEach(c => compPids.push(c.pid)));
    const quantPids = [...new Set([...productIds, ...basePids, ...compPids])];

    const qohMap = {};
    if (quantPids.length > 0) {
      const quantRecs = await odooCall(uid, 'stock.quant', 'search_read',
        [[['location_id','in',LOC_IDS],['product_id','in',quantPids]]],
        { fields: ['product_id','quantity'], limit: 5000 });
      quantRecs.forEach(q => {
        const pid = Array.isArray(q.product_id) ? q.product_id[0] : q.product_id;
        qohMap[pid] = (qohMap[pid]||0) + (q.quantity||0);
      });
    }

    // Step 4: PO notes — linked POs via origin
    const poNoteMap = {};
    const poHeaders = await odooCall(uid, 'purchase.order', 'search_read',
      [[['state','in',['purchase','done']],['origin','in',orderNames]]],
      { fields: ['id','name','origin','partner_id'], limit: 200 });

    if (poHeaders.length > 0) {
      const poIds = poHeaders.map(p => p.id);
      const poInfoMap = {};
      poHeaders.forEach(p => {
        poInfoMap[p.id] = { name: p.name, supplier: Array.isArray(p.partner_id)?p.partner_id[1]:'', origin: p.origin };
      });
      const poLineRecs = await odooCall(uid, 'purchase.order.line', 'search_read',
        [[['order_id','in',poIds]]],
        { fields: ['order_id','product_id','product_qty','qty_received','date_planned'], limit: 1000 });
      poLineRecs.forEach(l => {
        const outstanding = (l.product_qty||0) - (l.qty_received||0);
        if (outstanding <= 0) return;
        const oid = Array.isArray(l.order_id) ? l.order_id[0] : l.order_id;
        const info = poInfoMap[oid];
        if (!info) return;
        if (!poNoteMap[info.origin]) poNoteMap[info.origin] = [];
        poNoteMap[info.origin].push({
          poName: info.name,
          supplier: info.supplier,
          product: Array.isArray(l.product_id) ? l.product_id[1] : '',
          qty: outstanding,
          due: l.date_planned ? l.date_planned.slice(0,10) : '',
        });
      });
    }

    // Non-stock: only flag products with zero QOH AND on a dropship route
    // x_studio_stocked_item is unreliable — many core products have it unticked
    const nonStockPids = new Set(); // now determined per-line below using qoh + route

    // Gate kit QOH = lowest number of complete sets across all parts
    const gateQoh = {};
    Object.entries(gateKitMap).forEach(([gpid, g]) => {
      let sets = Infinity;
      g.comps.forEach(c => {
        const have = Math.max(0, qohMap[c.pid] || 0);
        sets = Math.min(sets, c.qty > 0 ? Math.floor(have / c.qty + 1e-9) : Infinity);
      });
      gateQoh[gpid] = sets === Infinity ? 0 : sets;
    });

    // Build line map
    const linesByOrder = {};
    lines.forEach(l => {
      const oid = Array.isArray(l.order_id) ? l.order_id[0] : l.order_id;
      const pid = Array.isArray(l.product_id) ? l.product_id[0] : l.product_id;
      const kit = kitBaseMap[pid];
      const stockPid = kit ? kit.basePid : pid;
      // Only show what is still to ship (field comparison done in JS, not in the domain)
      const ordered   = l.product_uom_qty || 0;
      const delivered = l.qty_delivered || 0;
      const remaining = ordered - delivered;
      if (remaining <= 0) return;
      if (!linesByOrder[oid]) linesByOrder[oid] = [];
      linesByOrder[oid].push({
        product:     Array.isArray(l.product_id) ? l.product_id[1] : '',
        product_id:  pid,
        description: l.name || '',
        qty:         remaining,
        orderedQty:  ordered,
        deliveredQty: delivered,
        uom:         Array.isArray(l.product_uom) ? l.product_uom[1] : '',
        qoh:         gateQoh[pid] !== undefined ? gateQoh[pid]
                     : (qohMap[stockPid] !== undefined ? qohMap[stockPid] : 0),
        qohCode:     kit ? kit.baseCode : '', // set when QOH is taken from the base post code
        qohSets:     gateQoh[pid] !== undefined, // gate kit: QOH = complete sets from parts
        dropship:    (Array.isArray(l.route_id) ? l.route_id[0] : (l.route_id||0)) === 9,
        nonStock:    false, // only dropship flag used — x_studio_stocked_item unreliable
      });
    });

    // Build picking maps
    const pickMap = {}, pickIdMap = {}, delMap = {}, transportMap = {}, noteMap = {};
    // Picking names may carry a warehouse prefix (KIRK/PICK/23154) or not (PICK/22772).
    // Prefer the open PICK (not done) — on part-shipped orders the first PICK is already done.
    const isPick = n => /(^|\/)PICK\//.test(n || '');
    const isDel  = n => /(^|\/)(DEL|OUT)\//.test(n || '');
    const pickOpen = {};
    pickings.forEach(p => {
      const sid = Array.isArray(p.sale_id) ? p.sale_id[0] : p.sale_id;
      if (!sid) return;
      if (isPick(p.name)) {
        const open = p.state !== 'done';
        if (!pickIdMap[sid] || (open && !pickOpen[sid])) {
          pickMap[sid] = p.scheduled_date || '';
          pickIdMap[sid] = p.id;
          pickOpen[sid] = open;
        }
      }
      if (isDel(p.name) && !delMap[sid]) delMap[sid] = p.scheduled_date || '';
      if (p.picking_type_code === 'outgoing') {
        const t = p.x_studio_transport_company || (Array.isArray(p.carrier_id)?p.carrier_id[1]:'') || '';
        if (t && !transportMap[sid]) transportMap[sid] = t;
        if (p.note && !noteMap[sid]) noteMap[sid] = p.note;
      }
    });

    const result = orders.map(o => ({
      id:              o.id,
      name:            o.name,
      customer:        Array.isArray(o.partner_id) ? o.partner_id[1] : '',
      ref:             o.client_order_ref || '',
      tag_ids:         Array.isArray(o.tag_ids) ? o.tag_ids : [],
      team:            Array.isArray(o.team_id) ? o.team_id[1] : '',
      commitment_date: o.commitment_date || '',
      pick_date:       pickMap[o.id] || '',
      // 'partial' is normalised to 'started' so the dashboard treats both as Part Shipped
      delivery_status: o.delivery_status === 'partial' ? 'started' : (o.delivery_status || ''),
      salesperson:     Array.isArray(o.user_id) ? o.user_id[1] : '',
      transport:       transportMap[o.id] || '',
      note:            noteMap[o.id] || '',
      pick_id:         pickIdMap[o.id] || null,
      poNotes:         poNoteMap[o.name] || [],
      lines:           linesByOrder[o.id] || [],
    }));

    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      body: JSON.stringify({ orders: result }),
    };

  } catch(err) {
    return {
      statusCode: 500,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: err.message, stack: err.stack ? err.stack.slice(0,400) : '' }),
    };
  }
};
