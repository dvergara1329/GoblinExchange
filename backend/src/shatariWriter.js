const fs = require('fs').promises;
const Path = require('path');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const atomicWrite = async (path, data) => {
    const tempPath = `${path}.atomicWrite.${process.pid}`;
    await fs.writeFile(tempPath, data);
    for (let attempt = 0; attempt < 5; attempt++) {
        try {
            await fs.rename(tempPath, path);
            return;
        } catch (err) {
            if ((err.code === 'EPERM' || err.code === 'EBUSY') && attempt < 4) {
                await sleep(50 * (attempt + 1));
                continue;
            }
            try {
                await fs.unlink(tempPath);
            } catch (_) {
                // ignore
            }
            throw err;
        }
    }
};

module.exports = async (path, data, atomic = true) => {
    const writer = atomic ? atomicWrite : fs.writeFile;
    try {
        await writer(path, data);
    } catch (error) {
        if (error.code === 'ENOENT') {
            const parent = Path.dirname(path);

            await fs.mkdir(parent, {recursive: true});
            await writer(path, data);
        } else {
            throw error;
        }
    }
};
