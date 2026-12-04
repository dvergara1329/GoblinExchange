const Path = require('path');

module.exports = new function () {
    this.MS_SEC = 1000;
    this.MS_MINUTE = 60 * this.MS_SEC;
    this.MS_HOUR = 60 * this.MS_MINUTE;
    this.MS_DAY = 24 * this.MS_HOUR;

    this.MAX_HISTORY = 2 * this.MS_DAY;

    this.DATA_DIR = Path.resolve(__dirname, '..', 'data');
    this.API_DIR = Path.resolve(__dirname, '..', 'api');
    this.GAME_DIR = product => Path.resolve(__dirname, '..', 'game', product);

    this.PRODUCT_MAINLINE = 'mainline';
    this.PRODUCT_FOREVER = 'forever';

    this.REALM_ID_MASK = 0x3fff;
    this.FOREVER_ID_BASE = 0x9000;

    this.CLASS_WEAPON = 2;
    this.CLASS_ARMOR = 4;
    this.CLASS_PROJECTILE = 6;
    this.CLASS_QUIVER = 11;
    this.CLASS_BATTLE_PET = 17;
    this.CLASS_PROFESSION = 19;
    this.CLASSES_EQUIPMENT = [this.CLASS_WEAPON, this.CLASS_ARMOR, this.CLASS_PROFESSION];
    this.CLASSES_WITH_SPECIFICS = [this.CLASS_WEAPON, this.CLASS_ARMOR, this.CLASS_BATTLE_PET, this.CLASS_PROFESSION];
    this.CLASSES_EQUIPMENT_FOREVER = [this.CLASS_WEAPON, this.CLASS_ARMOR];
    this.CLASSES_WITH_SPECIFICS_FOREVER = [this.CLASS_WEAPON, this.CLASS_ARMOR];

    this.getEquipmentClasses = product => product === this.PRODUCT_FOREVER
        ? this.CLASSES_EQUIPMENT_FOREVER
        : this.CLASSES_EQUIPMENT;
    this.getSpecificsClasses = product => product === this.PRODUCT_FOREVER
        ? this.CLASSES_WITH_SPECIFICS_FOREVER
        : this.CLASSES_WITH_SPECIFICS;

    this.COPPER_SILVER = 100;
    this.COPPER_GOLD = 100 * this.COPPER_SILVER;

    this.UINT48_MAX = 0xFFFFFFFFFFFF;

    this.readUInt48LE = (buf, offset) =>
        buf.readUInt32LE(offset) + buf.readUInt16LE(offset + 4) * 0x100000000;

    this.writeUInt48LE = (buf, value, offset) => {
        const clamped = Math.min(0xFFFFFFFFFFFF, Math.max(0, Math.round(Number(value) || 0)));
        buf.writeUInt32LE(clamped % 0x100000000, offset);
        buf.writeUInt16LE(Math.floor(clamped / 0x100000000), offset + 4);
    };

    this.MODIFIER_BATTLE_PET_QUALITY = 2; // This totally isn't what modifier 2 means, but I want to store quality and they don't have a mod for that.
    this.MODIFIER_BATTLE_PET_SPECIES = 3;
    this.MODIFIER_BATTLE_PET_BREED = 4;
    this.MODIFIER_BATTLE_PET_LEVEL = 5;
    this.MODIFIER_BATTLE_PET_CREATUREDISPLAYID = 6;
    this.MODIFIER_TIMEWALKER_LEVEL = 9;

    this.ITEM_PET_CAGE = 82800;

    this.LOCALES = ['enus', 'dede', 'eses', 'frfr', 'itit', 'ptbr', 'ruru', 'zhtw', 'kokr', 'esmx'];

    // Items from expansions before this value are skipped when being selective about variation inclusion.
    this.VARIATION_EXPANSION_CUTOFF = {
        mainline: 12,
        forever: 0,
    };

    this.PLAYER_LEVEL_CAP = 90;
    this.PLAYER_LEVEL_CAP_BY_PRODUCT = {
        mainline: 90,
        forever: 60,
    };

    // WoW Forever (1.60.1 / dynamic-forever-us) auction houses by ruleset and faction.
    // Blizzard's /data/wow/ruleset/{id}/auctions/ returns all 15 houses regardless of rulesetId;
    // the houseId uniquely identifies ruleset + faction. Hardcore (ruleset 4) is pre-allocated
    // by Blizzard with empty houses until launch.
    this.FOREVER_DEFAULT_QUERY_RULESET_ID = 2;
    this.FOREVER_RULESETS = [
        {
            rulesetId: 2,
            slug: 'pve',
            name: 'PvE',
            upcoming: false,
            houses: [
                {houseId: 111, faction: 'alliance'},
                {houseId: 114, faction: 'horde'},
                {houseId: 117, faction: 'neutral'},
            ],
        },
        {
            rulesetId: 1,
            slug: 'pvp',
            name: 'PvP',
            upcoming: false,
            houses: [
                {houseId: 110, faction: 'alliance'},
                {houseId: 113, faction: 'horde'},
                {houseId: 116, faction: 'neutral'},
            ],
        },
        {
            rulesetId: 3,
            slug: 'rp',
            name: 'Roleplay',
            upcoming: false,
            houses: [
                {houseId: 119, faction: 'alliance'},
                {houseId: 120, faction: 'horde'},
                {houseId: 121, faction: 'neutral'},
            ],
        },
        {
            rulesetId: 15,
            slug: 'rppvp',
            name: 'Roleplay PvP',
            upcoming: false,
            houses: [
                {houseId: 123, faction: 'alliance'},
                {houseId: 124, faction: 'horde'},
                {houseId: 125, faction: 'neutral'},
            ],
        },
        {
            rulesetId: 4,
            slug: 'hardcore',
            name: 'Hardcore',
            upcoming: true,
            houses: [
                {houseId: 112, faction: 'alliance'},
                {houseId: 115, faction: 'horde'},
                {houseId: 118, faction: 'neutral'},
            ],
        },
    ];
};
