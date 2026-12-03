// Copia los JSON generados por shatari-data (out/mainline y/o out/forever) a las carpetas del backend y frontend.
// Uso:
//   node tools/copy-generated-data.js <ruta a shatari-data>/out/mainline
//   node tools/copy-generated-data.js <ruta a shatari-data>/out/forever
//   node tools/copy-generated-data.js <ruta a shatari-data>/out          (copia mainline y/o forever si existen)
//   node tools/copy-generated-data.js <carpeta> [mainline|forever]
const fs = require('fs');
const path = require('path');

const sourceArg = process.argv[2];
const explicitProduct = process.argv[3] ? process.argv[3].toLowerCase() : null;

if (!sourceArg || !fs.existsSync(sourceArg)) {
    console.error('Uso: node tools/copy-generated-data.js <ruta a shatari-data>/out/[mainline|forever] [mainline|forever]');
    process.exit(1);
}

const VALID_PRODUCTS = ['mainline', 'forever'];
if (explicitProduct && !VALID_PRODUCTS.includes(explicitProduct)) {
    console.error(`Producto invalido: "${explicitProduct}". Usa "mainline" o "forever".`);
    process.exit(1);
}

const root = path.resolve(__dirname, '..');
const globToRegExp = pattern => new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');

const backendFiles = ['battlepets.json', 'bonuses.json', 'items.all.json'];
const frontendFiles = [
    'craftingQualities.json', 'battlepets.json', 'battlepets.*.json', 'categories.*.json', 'items.unbound.json',
    'names.unbound.*.json', 'name-suffixes.*.json', 'globalStrings.*.json', 'vendor.json', 'bonusToStats.json',
    'bonusToSockets.json',
];
const requiredFiles = ['items.all.json', 'battlepets.json', 'bonuses.json', 'items.unbound.json'];

function copyMatching(sourceDir, patterns, destination) {
    fs.mkdirSync(destination, {recursive: true});
    const available = fs.readdirSync(sourceDir);
    const matchers = patterns.map(globToRegExp);
    const names = available.filter(name => matchers.some(re => re.test(name)));
    names.forEach(name => fs.copyFileSync(path.join(sourceDir, name), path.join(destination, name)));
    console.log(`${names.length} archivos copiados a ${destination}`);

    return names;
}

function copyProduct(sourceDir, product) {
    const missing = requiredFiles.filter(name => !fs.existsSync(path.join(sourceDir, name)));
    if (missing.length) {
        console.error(`Faltan archivos en ${sourceDir} (${product}): ${missing.join(', ')}. Ejecuta antes shatari-data.`);
        process.exit(1);
    }

    const toBackend = path.join(root, 'backend', 'game', product);
    const toFrontend = path.join(root, 'frontend', 'json', product);
    console.log(`[${product}] Copiando desde ${sourceDir}...`);
    copyMatching(sourceDir, backendFiles, toBackend);
    copyMatching(sourceDir, frontendFiles, toFrontend);
}

const resolvedSource = path.resolve(sourceArg);
if (!explicitProduct && !fs.existsSync(path.join(resolvedSource, 'items.all.json'))) {
    const foundSubdirs = VALID_PRODUCTS.filter(p => fs.existsSync(path.join(resolvedSource, p, 'items.all.json')));
    if (foundSubdirs.length > 0) {
        foundSubdirs.forEach(p => copyProduct(path.join(resolvedSource, p), p));
        console.log('Listo. Ya puedes ejecutar start.bat.');
        process.exit(0);
    }
}

const baseName = path.basename(resolvedSource).toLowerCase();
const product = explicitProduct || (VALID_PRODUCTS.includes(baseName) ? baseName : 'mainline');
copyProduct(resolvedSource, product);
console.log('Listo. Ya puedes ejecutar start.bat.');
