// Copia los JSON generados por shatari-data (carpeta out/mainline) a las carpetas que usan el backend y el frontend.
// Uso: node tools/copy-generated-data.js <ruta a shatari-data>/out/mainline
const fs = require('fs');
const path = require('path');

const source = process.argv[2];
if (!source || !fs.existsSync(source)) {
    console.error('Uso: node tools/copy-generated-data.js <ruta a shatari-data>/out/mainline');
    process.exit(1);
}

const root = path.resolve(__dirname, '..');
const toBackend = path.join(root, 'backend', 'game', 'mainline');
const toFrontend = path.join(root, 'frontend', 'json', 'mainline');

const globToRegExp = pattern => new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');

const backendFiles = ['battlepets.json', 'bonuses.json', 'items.all.json'];
const frontendFiles = [
    'craftingQualities.json', 'battlepets.json', 'battlepets.*.json', 'categories.*.json', 'items.unbound.json',
    'names.unbound.*.json', 'name-suffixes.*.json', 'globalStrings.*.json', 'vendor.json', 'bonusToStats.json',
    'bonusToSockets.json',
];

function copyMatching(patterns, destination) {
    fs.mkdirSync(destination, {recursive: true});
    const available = fs.readdirSync(source);
    const matchers = patterns.map(globToRegExp);
    const names = available.filter(name => matchers.some(re => re.test(name)));
    names.forEach(name => fs.copyFileSync(path.join(source, name), path.join(destination, name)));
    console.log(`${names.length} archivos copiados a ${destination}`);

    return names;
}

const required = ['items.all.json', 'battlepets.json', 'bonuses.json', 'items.unbound.json'];
const missing = required.filter(name => !fs.existsSync(path.join(source, name)));
if (missing.length) {
    console.error(`Faltan archivos en ${source}: ${missing.join(', ')}. Ejecuta antes shatari-data.`);
    process.exit(1);
}

copyMatching(backendFiles, toBackend);
copyMatching(frontendFiles, toFrontend);
console.log('Listo. Ya puedes ejecutar start.bat.');
