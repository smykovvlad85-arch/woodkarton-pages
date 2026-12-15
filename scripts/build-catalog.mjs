import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const out = path.resolve('dist');

async function fetchCatalog() {
  const { CATALOG_EXPORT_URL, CATALOG_EXPORT_SECRET } = process.env;
  const url = new URL(CATALOG_EXPORT_URL);
  if (url.origin !== 'https://script.google.com' || !/^\/macros\/s\/[\w-]+\/exec$/.test(url.pathname) ||
      url.search || url.hash || url.username || url.password || !CATALOG_EXPORT_SECRET ||
      CATALOG_EXPORT_SECRET.length < 32 || CATALOG_EXPORT_SECRET.length > 200) {
    throw new Error('Invalid catalog configuration.');
  }
  const signal = AbortSignal.timeout(60_000);
  let response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: CATALOG_EXPORT_SECRET }),
    redirect: 'manual',
    signal,
  });
  if ([301, 302, 303].includes(response.status)) {
    const target = new URL(response.headers.get('location') ?? '', url);
    if (target.origin !== 'https://script.googleusercontent.com' || target.pathname !== '/macros/echo') {
      throw new Error('Google Apps Script did not return an export.');
    }
    response = await fetch(target, { redirect: 'error', signal });
  }
  if (!response.ok || !response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('Catalog export unavailable.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 16_000_000) throw new Error('Catalog export too large.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const fixture = process.env.NODE_ENV === 'test' && process.env.CATALOG_TEST_FILE;
const data = fixture ? JSON.parse(await readFile(fixture, 'utf8')) : await fetchCatalog();
if (data?.error === 'catalog-invalid' && Number.isSafeInteger(data.row)) {
  const sheet = data.sheet === "Плёнка" ? "Плёнка" : "Каталог";
  throw new Error(`Исправьте строку ${data.row} на вкладке «${sheet}» и запустите публикацию повторно.`);
}
if (!data?.ok || data.version!==1 || !Array.isArray(data.products) ||
    data.products.length>300 || !data.assets || Array.isArray(data.assets))
  throw new Error('Catalog export was rejected');

await rm(out, { recursive: true, force: true });
await mkdir(out);
for (const name of ['index.html', 'privacy.html', '.nojekyll', 'CNAME', 'assets']) {
  await cp(name, path.join(out, name), { recursive: true });
}

let size=0;
const photos=new Set();
const photoHashes = [];
await mkdir(path.join(out,'catalog-photos'));
for (const [file,b64] of Object.entries(data.assets).sort(([a], [b]) => a.localeCompare(b))) {
  if (!/^[\w-]{24}\.(jpg|png|webp)$/.test(file) ||
      typeof b64!=='string' || b64.length>400000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64))
    throw new Error('Invalid photo');
  const b=Buffer.from(b64,'base64');
  const jpg=b[0]===255&&b[1]===216&&b[2]===255;
  const png=b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'));
  const webp=b.subarray(0,4).toString()==='RIFF'&&b.subarray(8,12).toString()==='WEBP';
  if (file.endsWith('.jpg')?!jpg:file.endsWith('.png')?!png:!webp)
    throw new Error('Photo type does not match');
  size+=b.length;
  if (size>10000000) throw new Error('Catalog photos exceed size limit');
  await writeFile(path.join(out,'catalog-photos',file),b);
  photos.add('/catalog-photos/'+file);
  photoHashes.push([file, createHash('sha256').update(b).digest('hex')]);
}
const strings=(s,max,optional=false)=>typeof s==='string' && (optional||s.length>0)&&s.length<=max;
const integer=(n,max,min=1)=>Number.isSafeInteger(n)&&n>=min&&n<=max;
const ids=new Set();
const products=data.products.map(p=>{
  const film = p?.group === 'film';
  const stocked = film || p?.group === 'stock';
  const dimensionsValid = film
    ? integer(p.rollWidthMm, 9999) && Number.isFinite(p.rollLengthM) && p.rollLengthM > 0 && p.rollLengthM <= 99999 && /^[0-9]+(\.[0-9]{1,2})?$/.test(String(p.rollLengthM))
    : p && [p.length, p.width, p.height].every(n => integer(n, 9999));
  const stockValid = film && p.stock === null || (stocked ? integer(p.stock,100000000) : p?.stock === null);
  if (!p || typeof p.id!=='string' || !/^[\w-]{20}$/.test(p.id) || ids.has(p.id) ||
      !strings(p.sku,60)||!strings(p.name,140)||!strings(p.description,1600,true)||
      !(film ? p.kind === 'film' : ['stock','self','four'].includes(p.group) && ['self','four'].includes(p.kind))||
      !dimensionsValid||!stockValid||
      !Array.isArray(p.prices)||p.prices.length>3||(stocked&&!p.prices.length)||
      p.prices.some(({quantity,rubles},i)=>!integer(quantity,100000000)||
        !Number.isFinite(rubles)||rubles<=0||rubles>1000000||!/^[0-9]+(\.[0-9]{1,2})?$/.test(String(rubles))||
        (i>0&&quantity<=p.prices[i-1].quantity))||
      !((film ? p.image === '/assets/film.webp' : ['/assets/mailer.webp','/assets/carton.webp'].includes(p.image)) || photos.has(p.image)))
    throw new Error('Invalid product');
  ids.add(p.id);
  const {id,sku,name,group,kind,length,width,height,stock,description,prices,image}=p;
  const base = {id,sku,name,group,kind,stock,description,prices,image};
  return film
    ? {...base,rollWidthMm:p.rollWidthMm,rollLengthM:p.rollLengthM,
        ...(sku === 'ПЛ-ПРИМЕР' && name.startsWith('Пример — ') ? {demo:true} : {})}
    : {id,sku,name,group,kind,length,width,height,stock,description,prices,image,material:'Гофрокартон'};
});
const js=JSON.stringify(products).replaceAll('<','\\u003c').replaceAll('\u2028','\\u2028').replaceAll('\u2029','\\u2029');
const catalogScript = 'window.WOODPACK_CATALOG = ' + js + ';';
const indexPath = path.join(out, 'index.html');
const index = await readFile(indexPath, 'utf8');
const catalogTag = '<script defer src="./catalog.js"></script>';
if (!index.includes(catalogTag)) throw new Error('Catalog script tag is missing from index.html.');
await writeFile(indexPath, index.replace(catalogTag, () => '<script>' + catalogScript + '</script>'));
await writeFile(path.join(out, 'catalog.js'), catalogScript + '\n');
const version = createHash('sha256').update(JSON.stringify([products, photoHashes])).digest('hex');
await writeFile(path.join(out, 'catalog-version.txt'), version + '\n');
console.log('Catalog built: '+products.length+' item(s), '+photos.size+' photo(s).');
