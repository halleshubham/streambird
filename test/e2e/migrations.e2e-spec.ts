import { Client as PgClient } from 'pg';
import { E2E_DATABASE_URL, describeE2E } from './harness';
import { runMigrations } from '../../src/config/migrate';

/**
 * Reproduces "production before migration N, with real rows" and applies the
 * rest -- the only way to know a migration is safe for existing data.
 */
describeE2E('migrations: applying 0012+ on top of existing data', () => {
  const dbName = `e2e_migrate_${Date.now()}`;
  const urlFor = (db: string) => {
    const u = new URL(E2E_DATABASE_URL!);
    u.pathname = `/${db}`;
    return u.toString();
  };
  const adminUrl = urlFor('postgres');

  beforeAll(async () => {
    const admin = new PgClient({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${dbName}`);
    await admin.end();
  });
  afterAll(async () => {
    const admin = new PgClient({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await admin.end();
  });

  it('keeps every existing account on its tier, turns a hand-edited allowance into an override, and is re-runnable', async () => {
    const url = urlFor(dbName);
    await runMigrations(url, { upTo: '0011', quiet: true });

    const db = new PgClient({ connectionString: url });
    await db.connect();
    await db.query(
      `INSERT INTO accounts (name, api_key_hash, current_tier, included_hours_per_month) VALUES
        ('a-free', 'h1', 'free', 2), ('b-pro-default', 'h2', 'pro', 30), ('c-pro-custom', 'h3', 'pro', 55), ('d-ent', 'h4', 'enterprise', 100)`,
    );

    await db.query(`INSERT INTO users (email, account_id) SELECT 'old-user@e2e.test', id FROM accounts WHERE name = 'a-free'`);

    await runMigrations(url, { quiet: true }); // 0012 onwards
    await runMigrations(url, { quiet: true }); // and again: nothing left to do, no error

    const { rows } = await db.query('SELECT name, plan_key, included_hours_override AS ov, plan_expires_at FROM accounts ORDER BY name');
    expect(rows.map((r) => [r.name, r.plan_key, r.ov === null ? null : Number(r.ov), r.plan_expires_at])).toEqual([
      ['a-free', 'free', null, null],
      ['b-pro-default', 'pro', null, null],
      ['c-pro-custom', 'pro', 55, null],
      ['d-ent', 'enterprise', null, null],
    ]);

    const plans = await db.query('SELECT key, included_hours_per_month AS h, max_destinations AS d, max_guests AS g, price_inr AS p FROM plans ORDER BY sort_order');
    expect(plans.rows.map((r) => [r.key, r.h === null ? null : Number(r.h), r.d, r.g, r.p])).toEqual([
      ['free', 5, 1, 2, 0],
      ['lite', 8, 1, 3, 299],
      ['starter', 20, 2, 4, 999],
      ['pro', 200, 4, 8, 1999],
      ['enterprise', 200, 8, 10, 4999],
      ['day_pass', null, 4, 10, 199],
    ]);

    // The ladder is moved only while a plan still has its seeded values: an admin-edited plan is left alone.
    await db.query(`DELETE FROM schema_migrations WHERE filename LIKE '0015%'`);
    await db.query(`UPDATE plans SET included_hours_per_month = 25, price_inr = 1099 WHERE key = 'starter'`);
    await runMigrations(url, { quiet: true });
    const edited = await db.query(`SELECT included_hours_per_month AS h, price_inr AS p FROM plans WHERE key = 'starter'`);
    expect([Number(edited.rows[0].h), edited.rows[0].p]).toEqual([25, 1099]);

    // 2K tier (0017): Pro and Business move up from the seeded Full HD; the rest stay; an admin-edited plan is left alone.
    const q = await db.query(`SELECT key, max_resolution FROM plans ORDER BY sort_order`);
    expect(q.rows.map((r) => [r.key, r.max_resolution])).toEqual([['free', 'fhd'], ['lite', 'fhd'], ['starter', 'fhd'], ['pro', 'qhd'], ['enterprise', 'qhd'], ['day_pass', 'hd']]);
    await db.query(`DELETE FROM schema_migrations WHERE filename LIKE '0017%'`);
    await db.query(`UPDATE plans SET max_resolution = 'hd' WHERE key = 'pro'`);
    await db.query(`UPDATE plans SET max_resolution = 'fhd' WHERE key = 'enterprise'`);
    await runMigrations(url, { quiet: true });
    const q2 = await db.query(`SELECT key, max_resolution FROM plans WHERE key IN ('pro', 'enterprise') ORDER BY sort_order`);
    expect(q2.rows.map((r) => [r.key, r.max_resolution])).toEqual([['pro', 'hd'], ['enterprise', 'qhd']]);
    await expect(db.query(`UPDATE plans SET max_resolution = 'bogus' WHERE key = 'free'`)).rejects.toThrow();

    // Recording (0018): Pro and Business get it, the rest do not; an admin's later choice survives a re-run.
    const rec = await db.query(`SELECT key, can_record FROM plans ORDER BY sort_order`);
    expect(rec.rows.map((r) => [r.key, r.can_record])).toEqual([['free', false], ['lite', false], ['starter', false], ['pro', true], ['enterprise', true], ['day_pass', false]]);
    await db.query(`UPDATE plans SET can_record = false WHERE key = 'pro'`);
    await runMigrations(url, { quiet: true });
    expect((await db.query(`SELECT can_record FROM plans WHERE key = 'pro'`)).rows[0].can_record).toBe(false);

    // Green screen (0019): Pro and Business get it, the rest do not; an admin's later choice survives a re-run.
    const chroma = await db.query(`SELECT key, can_chroma_key FROM plans ORDER BY sort_order`);
    expect(chroma.rows.map((r) => [r.key, r.can_chroma_key])).toEqual([['free', false], ['lite', false], ['starter', false], ['pro', true], ['enterprise', true], ['day_pass', false]]);
    await db.query(`UPDATE plans SET can_chroma_key = false WHERE key = 'pro'`);
    await runMigrations(url, { quiet: true });
    expect((await db.query(`SELECT can_chroma_key FROM plans WHERE key = 'pro'`)).rows[0].can_chroma_key).toBe(false);

    // Lower thirds (0021): Pro and Business get them, the rest do not; an admin's later choice survives a re-run.
    const lt = await db.query(`SELECT key, can_lower_third FROM plans ORDER BY sort_order`);
    expect(lt.rows.map((r) => [r.key, r.can_lower_third])).toEqual([['free', false], ['lite', false], ['starter', false], ['pro', true], ['enterprise', true], ['day_pass', false]]);
    await db.query(`UPDATE plans SET can_lower_third = false WHERE key = 'pro'`);
    await runMigrations(url, { quiet: true });
    expect((await db.query(`SELECT can_lower_third FROM plans WHERE key = 'pro'`)).rows[0].can_lower_third).toBe(false);

    // Brand storage and the watermark (0022): paid plans get an allowance, Free shows the mark; an admin's edit survives a re-run.
    const st = await db.query(`SELECT key, asset_storage_mb, watermark FROM plans ORDER BY sort_order`);
    expect(st.rows.map((r) => [r.key, r.asset_storage_mb, r.watermark])).toEqual([['free', 0, true], ['lite', 0, false], ['starter', 50, false], ['pro', 500, false], ['enterprise', 2048, false], ['day_pass', 0, false]]);
    await db.query(`UPDATE plans SET asset_storage_mb = 800, watermark = false WHERE key IN ('pro', 'free')`);
    await db.query(`DELETE FROM schema_migrations WHERE filename LIKE '0022%'`);
    await runMigrations(url, { quiet: true });
    expect((await db.query(`SELECT asset_storage_mb FROM plans WHERE key = 'pro'`)).rows[0].asset_storage_mb).toBe(800);

    // Asset library and brand kits (0023, 0024): a file in use cannot be deleted, deleting a kit frees its connections.
    const acct = (await db.query(`SELECT id FROM accounts LIMIT 1`)).rows[0].id;
    const asset = (await db.query(`INSERT INTO assets (account_id, kind, name, content_type, size_bytes, width, height, storage_key) VALUES ($1, 'logo', 'l', 'image/png', 10, 1, 1, 'k') RETURNING id`, [acct])).rows[0].id;
    const kit = (await db.query(`INSERT INTO brand_kits (account_id, name, logo_asset_id, is_default) VALUES ($1, 'Main', $2, true) RETURNING id`, [acct, asset])).rows[0].id;
    await expect(db.query(`DELETE FROM assets WHERE id = $1`, [asset])).rejects.toThrow();
    await expect(db.query(`INSERT INTO brand_kits (account_id, name, is_default) VALUES ($1, 'Second default', true)`, [acct])).rejects.toThrow(); // one default per account
    await expect(db.query(`INSERT INTO assets (account_id, kind, name, content_type, size_bytes, width, height, storage_key) VALUES ($1, 'video', 'v', 'x', 1, 1, 1, 'k2')`, [acct])).rejects.toThrow();
    await db.query(`DELETE FROM brand_kits WHERE id = $1`, [kit]);
    await db.query(`DELETE FROM assets WHERE id = $1`, [asset]);
    await expect(db.query(`SELECT brand_kit_id FROM platform_connections LIMIT 1`)).resolves.toBeDefined();

    // Pricing refresh (0025): Lite exists, Free has 5 hours, Pro and Business include 200; an admin's edits survive a re-run.
    const ph = await db.query(`SELECT key, included_hours_per_month AS h FROM plans WHERE key IN ('free', 'lite', 'pro', 'enterprise') ORDER BY sort_order`);
    expect(ph.rows.map((r) => [r.key, Number(r.h)])).toEqual([['free', 5], ['lite', 8], ['pro', 200], ['enterprise', 200]]);
    expect((await db.query(`SELECT included_hours_per_month AS h FROM accounts WHERE name = 'a-free'`)).rows[0].h).toBe('5.00'); // the account mirror followed
    await db.query(`UPDATE plans SET included_hours_per_month = 3 WHERE key = 'free'`); // admin edits Free,
    await db.query(`UPDATE plans SET included_hours_per_month = 50 WHERE key = 'pro'`); // Pro,
    await db.query(`UPDATE plans SET price_inr = 349, included_hours_per_month = 12 WHERE key = 'lite'`); // and Lite
    await db.query(`UPDATE plans SET included_hours_per_month = NULL WHERE key = 'enterprise'`); // and leaves Business unlimited (still seeded: gets the cap)
    await db.query(`UPDATE accounts SET included_hours_override = 7 WHERE name = 'c-pro-custom'`);
    await db.query(`DELETE FROM schema_migrations WHERE filename LIKE '0025%'`);
    await runMigrations(url, { quiet: true });
    const kept = await db.query(`SELECT key, included_hours_per_month AS h, price_inr AS p FROM plans WHERE key IN ('free', 'lite', 'pro', 'enterprise') ORDER BY sort_order`);
    expect(kept.rows.map((r) => [r.key, Number(r.h), r.p])).toEqual([['free', 3, 0], ['lite', 12, 349], ['pro', 50, 1999], ['enterprise', 200, 4999]]); // edits kept, only the still-unlimited plan moved
    const mirror = await db.query(`SELECT name, included_hours_per_month AS h FROM accounts WHERE name IN ('a-free', 'b-pro-default', 'c-pro-custom') ORDER BY name`);
    expect(mirror.rows.map((r) => [r.name, Number(r.h)])).toEqual([['a-free', 3], ['b-pro-default', 50], ['c-pro-custom', 7]]); // override first, then the plan's hours
    expect((await db.query(`SELECT count(*)::int AS n FROM plans WHERE key = 'lite'`)).rows[0].n).toBe(1); // Lite is never duplicated

    // Mobile numbers (0020): people who signed up before are never flagged to be asked; the columns survive a re-run.
    const before = await db.query(`SELECT phone, phone_required FROM users`);
    expect(before.rows).toEqual([{ phone: null, phone_required: false }]);
    await db.query(`UPDATE users SET phone = '+919876543210'`);
    await db.query(`DELETE FROM schema_migrations WHERE filename LIKE '0020%'`);
    await runMigrations(url, { quiet: true });
    expect((await db.query(`SELECT DISTINCT phone FROM users`)).rows.map((r) => r.phone)).toEqual(['+919876543210']);

    const settings = await db.query(`SELECT value FROM app_settings WHERE key = 'payments_enabled'`);
    expect(settings.rows[0].value).toBe(false); // payments ship OFF
    await expect(db.query(`SELECT razorpay_plan_id, razorpay_plan_amount_paise FROM plans LIMIT 1`)).resolves.toBeDefined();
    await expect(db.query(`SELECT count(*) FROM subscriptions`)).resolves.toBeDefined();
    await db.end();
  });

  it('0026 gives every existing YouTube/Facebook connection a unique live-link slug, leaves Twitch without, and is re-runnable', async () => {
    const live = `${dbName}_slug`;
    const admin = new PgClient({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${live}`);
    await admin.end();
    const url = urlFor(live);
    try {
      await runMigrations(url, { upTo: '0025', quiet: true });
      const db = new PgClient({ connectionString: url });
      await db.connect();
      const acct = (await db.query(`INSERT INTO accounts (name, api_key_hash) VALUES ('slug-acct', 'slug-hash') RETURNING id`)).rows[0].id;
      const rows: [string, string, boolean][] = [];
      for (let i = 0; i < 60; i++) rows.push([i % 3 === 0 ? 'youtube' : i % 3 === 1 ? 'facebook' : 'twitch', `ext-${i}`, i % 10 !== 0]);
      for (const [platform, ext, active] of rows) {
        await db.query(
          `INSERT INTO platform_connections (account_id, platform, credentials_ciphertext, external_account_id, label, is_active)
           VALUES ($1, $2::platform_enum, '\\x00', $3, $3, $4)`,
          [acct, platform, ext, active],
        );
      }

      await runMigrations(url, { quiet: true });
      await runMigrations(url, { quiet: true }); // no-op the second time

      const all = await db.query(`SELECT platform, live_slug, is_active FROM platform_connections`);
      const linked = all.rows.filter((r) => r.platform !== 'twitch');
      expect(linked).toHaveLength(40);
      for (const r of linked) expect(r.live_slug).toMatch(/^[0-9a-f]{10}$/); // deactivated ones too: a reconnect keeps its link
      expect(new Set(linked.map((r) => r.live_slug)).size).toBe(40);
      expect(all.rows.filter((r) => r.platform === 'twitch').every((r) => r.live_slug === null)).toBe(true);

      // A re-run (or a forced re-apply) never changes an existing slug.
      const before = new Map((await db.query(`SELECT id, live_slug FROM platform_connections`)).rows.map((r) => [r.id, r.live_slug]));
      await db.query(`DELETE FROM schema_migrations WHERE filename LIKE '0026%'`);
      await runMigrations(url, { quiet: true });
      const after = (await db.query(`SELECT id, live_slug FROM platform_connections`)).rows;
      for (const r of after) expect(r.live_slug).toBe(before.get(r.id));

      // Unique, and many NULLs are fine (the twitch rows have none).
      await expect(db.query(`UPDATE platform_connections SET live_slug = $1 WHERE id = (SELECT id FROM platform_connections WHERE platform = 'twitch' LIMIT 1)`, [linked[0].live_slug])).rejects.toThrow();
      await db.end();
    } finally {
      const a2 = new PgClient({ connectionString: adminUrl });
      await a2.connect();
      await a2.query(`DROP DATABASE IF EXISTS ${live}`);
      await a2.end();
    }
  });

  it('0027 keeps existing library files and kits, allows the new asset kind "ad", and ads are one per placement and protect their file', async () => {
    const live = `e2e_migrate_ads_${Date.now()}`;
    const admin = new PgClient({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${live}`);
    await admin.end();
    try {
      const url = urlFor(live);
      await runMigrations(url, { upTo: '0026', quiet: true });
      const db = new PgClient({ connectionString: url });
      await db.connect();
      // Production before 0027: an account with a logo, a wallpaper and a kit using both.
      const acct = (await db.query(`INSERT INTO accounts (name, api_key_hash, current_tier, included_hours_per_month) VALUES ('ads-acct', 'hads', 'pro', 30) RETURNING id`)).rows[0].id;
      const logo = (await db.query(`INSERT INTO assets (account_id, kind, name, content_type, size_bytes, width, height, storage_key) VALUES ($1, 'logo', 'l', 'image/png', 10, 1, 1, 'k1') RETURNING id`, [acct])).rows[0].id;
      const wall = (await db.query(`INSERT INTO assets (account_id, kind, name, content_type, size_bytes, width, height, storage_key) VALUES ($1, 'wallpaper', 'w', 'image/png', 10, 1, 1, 'k2') RETURNING id`, [acct])).rows[0].id;
      const kit = (await db.query(`INSERT INTO brand_kits (account_id, name, logo_asset_id, wallpaper_asset_id, is_default) VALUES ($1, 'Main', $2, $3, true) RETURNING id`, [acct, logo, wall])).rows[0].id;
      await expect(db.query(`INSERT INTO assets (account_id, kind, name, content_type, size_bytes, width, height, storage_key) VALUES ($1, 'ad', 'a', 'image/png', 10, 1, 1, 'k3')`, [acct])).rejects.toThrow(); // not allowed yet

      await runMigrations(url, { quiet: true });
      await runMigrations(url, { quiet: true }); // re-run: no-op
      await db.query(`DELETE FROM schema_migrations WHERE filename LIKE '0027%'`);
      await runMigrations(url, { quiet: true }); // forced re-apply: still fine

      // Existing rows are untouched and the kit has no ads.
      expect((await db.query(`SELECT kind FROM assets WHERE account_id = $1 ORDER BY kind`, [acct])).rows.map((r) => r.kind)).toEqual(['logo', 'wallpaper']);
      expect((await db.query(`SELECT logo_asset_id, wallpaper_asset_id FROM brand_kits WHERE id = $1`, [kit])).rows[0]).toEqual({ logo_asset_id: logo, wallpaper_asset_id: wall });
      expect((await db.query(`SELECT count(*)::int AS n FROM brand_kit_ads`)).rows[0].n).toBe(0);
      await expect(db.query(`INSERT INTO assets (account_id, kind, name, content_type, size_bytes, width, height, storage_key) VALUES ($1, 'video', 'v', 'x', 1, 1, 1, 'k4')`, [acct])).rejects.toThrow(); // other kinds still refused

      const ad = (await db.query(`INSERT INTO assets (account_id, kind, name, content_type, size_bytes, width, height, storage_key) VALUES ($1, 'ad', 'a', 'image/gif', 10, 1, 1, 'k5') RETURNING id`, [acct])).rows[0].id;
      const insertAd = (placement: string, mode = 'continuous', show: number | null = null, every: number | null = null) =>
        db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id, mode, show_sec, every_sec) VALUES ($1, $2, $3, $4, $5, $6)`, [kit, placement, ad, mode, show, every]);
      await insertAd('lower_third', 'interval', 15, 180);
      await expect(insertAd('lower_third')).rejects.toThrow(); // one ad per placement
      await expect(insertAd('top_banner')).rejects.toThrow(); // unknown placement
      await expect(insertAd('side_third', 'sometimes')).rejects.toThrow(); // unknown mode
      await expect(insertAd('side_third', 'interval', 15, null)).rejects.toThrow(); // interval needs both numbers
      await expect(insertAd('side_third', 'interval', 0, 10)).rejects.toThrow(); // range
      await expect(insertAd('side_third', 'interval', 10, 86401)).rejects.toThrow();
      await insertAd('side_third');
      await expect(db.query(`DELETE FROM assets WHERE id = $1`, [ad])).rejects.toThrow(); // RESTRICT: a file in use stays
      await db.query(`DELETE FROM brand_kits WHERE id = $1`, [kit]); // the kit's ads go with it
      expect((await db.query(`SELECT count(*)::int AS n FROM brand_kit_ads`)).rows[0].n).toBe(0);
      await db.query(`DELETE FROM assets WHERE id = $1`, [ad]);
      await db.end();
    } finally {
      const a2 = new PgClient({ connectionString: adminUrl });
      await a2.connect();
      await a2.query(`DROP DATABASE IF EXISTS ${live}`);
      await a2.end();
    }
  });

  it('0028 turns existing kit ads into the landscape set, adds the portrait set and the shrink switch, and ads are one per placement PER orientation', async () => {
    const live = `e2e_migrate_orient_${Date.now()}`;
    const admin = new PgClient({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${live}`);
    await admin.end();
    try {
      const url = urlFor(live);
      await runMigrations(url, { upTo: '0027', quiet: true });
      const db = new PgClient({ connectionString: url });
      await db.connect();
      // Production before 0028: a kit with a logo, a wallpaper and two ads.
      const acct = (await db.query(`INSERT INTO accounts (name, api_key_hash, current_tier, included_hours_per_month) VALUES ('orient-acct', 'horient', 'pro', 30) RETURNING id`)).rows[0].id;
      const asset = async (kind: string, key: string) =>
        (await db.query(`INSERT INTO assets (account_id, kind, name, content_type, size_bytes, width, height, storage_key) VALUES ($1, $2, $2, 'image/png', 10, 1, 1, $3) RETURNING id`, [acct, kind, key])).rows[0].id;
      const [logo, wall, adA, logoP] = [await asset('logo', 'o1'), await asset('wallpaper', 'o2'), await asset('ad', 'o3'), await asset('logo', 'o4')];
      const kit = (await db.query(`INSERT INTO brand_kits (account_id, name, logo_asset_id, wallpaper_asset_id, is_default) VALUES ($1, 'Main', $2, $3, true) RETURNING id`, [acct, logo, wall])).rows[0].id;
      await db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id) VALUES ($1, 'lower_third', $2), ($1, 'full_screen', $2)`, [kit, adA]);

      await runMigrations(url, { quiet: true });
      await runMigrations(url, { quiet: true }); // re-run: no-op
      await db.query(`DELETE FROM schema_migrations WHERE filename LIKE '0028%'`);
      await runMigrations(url, { quiet: true }); // forced re-apply: still fine

      // Existing rows are the landscape set; nothing was lost; the portrait set is empty; shrinking defaults to on.
      expect((await db.query(`SELECT placement, orientation FROM brand_kit_ads WHERE brand_kit_id = $1 ORDER BY placement`, [kit])).rows).toEqual([
        { placement: 'full_screen', orientation: 'landscape' },
        { placement: 'lower_third', orientation: 'landscape' },
      ]);
      expect((await db.query(`SELECT logo_asset_id, wallpaper_asset_id, logo_asset_id_portrait, wallpaper_asset_id_portrait, ads_shrink_picture FROM brand_kits WHERE id = $1`, [kit])).rows[0]).toEqual({
        logo_asset_id: logo,
        wallpaper_asset_id: wall,
        logo_asset_id_portrait: null,
        wallpaper_asset_id_portrait: null,
        ads_shrink_picture: true,
      });

      // The old insert shape (no orientation) still works and is landscape: an older release keeps running.
      await db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id) VALUES ($1, 'side_third', $2)`, [kit, adA]);
      expect((await db.query(`SELECT orientation FROM brand_kit_ads WHERE placement = 'side_third'`)).rows[0].orientation).toBe('landscape');

      // One ad per placement per orientation; unknown orientation refused.
      await db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id, orientation) VALUES ($1, 'lower_third', $2, 'portrait')`, [kit, adA]);
      await expect(db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id, orientation) VALUES ($1, 'lower_third', $2, 'portrait')`, [kit, adA])).rejects.toThrow();
      await expect(db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id) VALUES ($1, 'lower_third', $2)`, [kit, adA])).rejects.toThrow(); // landscape still unique
      await expect(db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id, orientation) VALUES ($1, 'full_screen', $2, 'square')`, [kit, adA])).rejects.toThrow();

      // Portrait logo files are protected like the others.
      await db.query(`UPDATE brand_kits SET logo_asset_id_portrait = $2 WHERE id = $1`, [kit, logoP]);
      await expect(db.query(`DELETE FROM assets WHERE id = $1`, [logoP])).rejects.toThrow();
      await db.query(`DELETE FROM brand_kits WHERE id = $1`, [kit]);
      await db.query(`DELETE FROM assets WHERE id = $1`, [logoP]);
      await db.end();
    } finally {
      const a2 = new PgClient({ connectionString: adminUrl });
      await a2.connect();
      await a2.query(`DROP DATABASE IF EXISTS ${live}`);
      await a2.end();
    }
  });

  it('0029 adds stream_presets next to existing accounts without touching them, and is re-runnable', async () => {
    const live = `e2e_migrate_presets_${Date.now()}`;
    const admin = new PgClient({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${live}`);
    await admin.end();
    try {
      const url = urlFor(live);
      await runMigrations(url, { upTo: '0028', quiet: true });
      const db = new PgClient({ connectionString: url });
      await db.connect();
      // Production before 0029: an account with a stream. Nothing about presets exists yet.
      const acct = (await db.query(`INSERT INTO accounts (name, api_key_hash, current_tier, included_hours_per_month) VALUES ('preset-acct', 'hpreset', 'pro', 30) RETURNING id`)).rows[0].id;
      await db.query(`INSERT INTO live_streams (account_id, title, status) VALUES ($1, 'before presets', 'ended')`, [acct]);
      expect((await db.query(`SELECT to_regclass('stream_presets') AS t`)).rows[0].t).toBeNull();

      await runMigrations(url, { quiet: true });
      await runMigrations(url, { quiet: true }); // re-run: no-op
      await db.query(`DELETE FROM schema_migrations WHERE filename LIKE '0029%'`);
      await runMigrations(url, { quiet: true }); // forced re-apply: still fine

      // The existing account and stream are untouched.
      expect((await db.query(`SELECT count(*)::int AS n FROM live_streams WHERE account_id = $1`, [acct])).rows[0].n).toBe(1);

      // A preset needs only a name; the config defaults to {} and the use time to null.
      const preset = (await db.query(`INSERT INTO stream_presets (account_id, name) VALUES ($1, 'Friday show') RETURNING id, config, last_used_at`, [acct])).rows[0];
      expect(preset.config).toEqual({});
      expect(preset.last_used_at).toBeNull();
      await db.query(`UPDATE stream_presets SET config = $2::jsonb WHERE id = $1`, [preset.id, JSON.stringify({ orientation: 'portrait', quality: 'hd' })]);
      await expect(db.query(`INSERT INTO stream_presets (account_id, name) VALUES ($1, $2)`, [acct, 'x'.repeat(81)])).rejects.toThrow(); // varchar(80)
      await expect(db.query(`INSERT INTO stream_presets (account_id, name) VALUES (gen_random_uuid(), 'orphan')`)).rejects.toThrow(); // account FK

      // Presets go with their account.
      await db.query(`DELETE FROM live_streams WHERE account_id = $1`, [acct]);
      await db.query(`DELETE FROM accounts WHERE id = $1`, [acct]);
      expect((await db.query(`SELECT count(*)::int AS n FROM stream_presets`)).rows[0].n).toBe(0);
      await db.end();
    } finally {
      const a2 = new PgClient({ connectionString: adminUrl });
      await a2.connect();
      await a2.query(`DROP DATABASE IF EXISTS ${live}`);
      await a2.end();
    }
  });

  it('0030 adds accounts.deleted_at (null for every existing account), is re-runnable, and a tombstoned account keeps its payments', async () => {
    const live = `e2e_migrate_deleted_${Date.now()}`;
    const admin = new PgClient({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${live}`);
    await admin.end();
    try {
      const url = urlFor(live);
      await runMigrations(url, { upTo: '0029', quiet: true });
      const db = new PgClient({ connectionString: url });
      await db.connect();
      // Production before 0030: a paying account with a user, and a free one.
      const paid = (await db.query(`INSERT INTO accounts (name, api_key_hash, current_tier, included_hours_per_month) VALUES ('paid-acct', 'hpaid', 'pro', 30) RETURNING id`)).rows[0].id;
      const free = (await db.query(`INSERT INTO accounts (name, api_key_hash, current_tier, included_hours_per_month) VALUES ('free-acct', 'hfree', 'free', 2) RETURNING id`)).rows[0].id;
      await db.query(`INSERT INTO users (email, account_id) VALUES ('paid-user@e2e.test', $1)`, [paid]);
      await db.query(
        `INSERT INTO payments (account_id, plan_key, kind, amount_paise, status, razorpay_order_id, receipt) VALUES ($1, 'pro', 'plan', 199900, 'paid', 'order_del_mig', 'rcpt_1')`,
        [paid],
      );

      await runMigrations(url, { quiet: true });
      await runMigrations(url, { quiet: true }); // re-run: no-op
      await db.query(`DELETE FROM schema_migrations WHERE filename LIKE '0030%'`);
      await runMigrations(url, { quiet: true }); // forced re-apply: IF NOT EXISTS keeps it fine

      // Nobody existing is marked deleted.
      expect((await db.query(`SELECT count(*)::int AS n FROM accounts WHERE deleted_at IS NOT NULL`)).rows[0].n).toBe(0);

      // The deletion shape: users go, the payment stays on an anonymous shell of the account.
      await db.query(`DELETE FROM users WHERE account_id = $1`, [paid]);
      await db.query(`UPDATE accounts SET name = 'Deleted account', api_key_hash = 'x', deleted_at = now() WHERE id = $1`, [paid]);
      expect((await db.query(`SELECT count(*)::int AS n FROM payments WHERE account_id = $1`, [paid])).rows[0].n).toBe(1);
      // An account with no payments is removed outright.
      await db.query(`DELETE FROM accounts WHERE id = $1`, [free]);
      expect((await db.query(`SELECT count(*)::int AS n FROM accounts`)).rows[0].n).toBe(1);
      await db.end();
    } finally {
      const a2 = new PgClient({ connectionString: adminUrl });
      await a2.connect();
      await a2.query(`DROP DATABASE IF EXISTS ${live}`);
      await a2.end();
    }
  });

  it('0031 widens the ad placement to l_shape without touching existing ads, and is re-runnable', async () => {
    const live = `e2e_migrate_lshape_${Date.now()}`;
    const admin = new PgClient({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${live}`);
    await admin.end();
    try {
      const url = urlFor(live);
      await runMigrations(url, { upTo: '0030', quiet: true });
      const db = new PgClient({ connectionString: url });
      await db.connect();
      // Production before 0031: a kit with ads in two placements and both orientations.
      const acct = (await db.query(`INSERT INTO accounts (name, api_key_hash, current_tier, included_hours_per_month) VALUES ('lshape-acct', 'hlshape', 'pro', 30) RETURNING id`)).rows[0].id;
      const ad = (await db.query(`INSERT INTO assets (account_id, kind, name, content_type, size_bytes, width, height, storage_key) VALUES ($1, 'ad', 'ad', 'image/png', 10, 1, 1, 'ls1') RETURNING id`, [acct])).rows[0].id;
      const kit = (await db.query(`INSERT INTO brand_kits (account_id, name, is_default) VALUES ($1, 'Main', true) RETURNING id`, [acct])).rows[0].id;
      await db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id, orientation) VALUES ($1, 'lower_third', $2, 'landscape'), ($1, 'full_screen', $2, 'portrait')`, [kit, ad]);
      // The old CHECK refuses the new value.
      await expect(db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id) VALUES ($1, 'l_shape', $2)`, [kit, ad])).rejects.toThrow();

      await runMigrations(url, { quiet: true });
      await runMigrations(url, { quiet: true }); // re-run: no-op
      await db.query(`DELETE FROM schema_migrations WHERE filename LIKE '0031%'`);
      await runMigrations(url, { quiet: true }); // forced re-apply: still fine

      // Existing ads are untouched.
      expect((await db.query(`SELECT placement, orientation FROM brand_kit_ads WHERE brand_kit_id = $1 ORDER BY placement`, [kit])).rows).toEqual([
        { placement: 'full_screen', orientation: 'portrait' },
        { placement: 'lower_third', orientation: 'landscape' },
      ]);
      // l_shape is accepted, once per orientation; other placements are still refused; the old release's inserts still work.
      await db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id) VALUES ($1, 'l_shape', $2)`, [kit, ad]);
      await db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id, orientation) VALUES ($1, 'l_shape', $2, 'portrait')`, [kit, ad]);
      await expect(db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id) VALUES ($1, 'l_shape', $2)`, [kit, ad])).rejects.toThrow(); // unique per orientation
      await expect(db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id) VALUES ($1, 'top_band', $2)`, [kit, ad])).rejects.toThrow();
      await db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id) VALUES ($1, 'side_third', $2)`, [kit, ad]);
      await db.query(`DELETE FROM brand_kits WHERE id = $1`, [kit]);
      await db.end();
    } finally {
      const a2 = new PgClient({ connectionString: adminUrl });
      await a2.connect();
      await a2.query(`DROP DATABASE IF EXISTS ${live}`);
      await a2.end();
    }
  });

  it('0032 adds brand_kits.thumbnail_asset_id (null for every existing kit), the thumbnail asset kind, and a deleted file just empties the slot', async () => {
    const live = `e2e_migrate_thumb_${Date.now()}`;
    const admin = new PgClient({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE ${live}`);
    await admin.end();
    try {
      const url = urlFor(live);
      await runMigrations(url, { upTo: '0031', quiet: true });
      const db = new PgClient({ connectionString: url });
      await db.connect();
      // Production before 0032: a default kit with a logo, and a stream thumbnail already stored the per-stream way.
      const acct = (await db.query(`INSERT INTO accounts (name, api_key_hash, current_tier, included_hours_per_month) VALUES ('thumb-acct', 'hthumb', 'pro', 30) RETURNING id`)).rows[0].id;
      const logo = (await db.query(`INSERT INTO assets (account_id, kind, name, content_type, size_bytes, width, height, storage_key) VALUES ($1, 'logo', 'logo', 'image/png', 10, 1, 1, 'th1') RETURNING id`, [acct])).rows[0].id;
      const kit = (await db.query(`INSERT INTO brand_kits (account_id, name, logo_asset_id, is_default) VALUES ($1, 'Main', $2, true) RETURNING id`, [acct, logo])).rows[0].id;
      await expect(db.query(`INSERT INTO assets (account_id, kind, name, content_type, size_bytes, width, height, storage_key) VALUES ($1, 'thumbnail', 't', 'image/png', 10, 1280, 720, 'th2')`, [acct])).rejects.toThrow(); // kind not known yet

      await runMigrations(url, { quiet: true });
      await runMigrations(url, { quiet: true }); // re-run: no-op
      await db.query(`DELETE FROM schema_migrations WHERE filename LIKE '0032%'`);
      await runMigrations(url, { quiet: true }); // forced re-apply: IF NOT EXISTS keeps it fine

      // The existing kit is unchanged and has no thumbnail.
      expect((await db.query(`SELECT logo_asset_id, thumbnail_asset_id, is_default FROM brand_kits WHERE id = $1`, [kit])).rows[0]).toEqual({ logo_asset_id: logo, thumbnail_asset_id: null, is_default: true });
      // The old release's insert shape (no thumbnail column) still works.
      await db.query(`INSERT INTO brand_kits (account_id, name) VALUES ($1, 'Old shape')`, [acct]);

      const thumb = (await db.query(`INSERT INTO assets (account_id, kind, name, content_type, size_bytes, width, height, storage_key) VALUES ($1, 'thumbnail', 't', 'image/png', 10, 1280, 720, 'th3') RETURNING id`, [acct])).rows[0].id;
      await db.query(`UPDATE brand_kits SET thumbnail_asset_id = $2 WHERE id = $1`, [kit, thumb]);
      expect((await db.query(`SELECT thumbnail_asset_id FROM brand_kits WHERE id = $1`, [kit])).rows[0].thumbnail_asset_id).toBe(thumb);
      // The index exists, and the other kinds still work.
      expect((await db.query(`SELECT count(*)::int AS n FROM pg_indexes WHERE indexname = 'brand_kits_thumbnail_asset_idx'`)).rows[0].n).toBe(1);
      await db.query(`INSERT INTO assets (account_id, kind, name, content_type, size_bytes, width, height, storage_key) VALUES ($1, 'ad', 'ad', 'image/png', 10, 1, 1, 'th4')`, [acct]);
      await expect(db.query(`INSERT INTO assets (account_id, kind, name, content_type, size_bytes, width, height, storage_key) VALUES ($1, 'poster', 'p', 'image/png', 10, 1, 1, 'th5')`, [acct])).rejects.toThrow();
      // A foreign key that points nowhere is refused; deleting the file (the API refuses while used, the database is the safety net) empties the slot instead of failing.
      await expect(db.query(`UPDATE brand_kits SET thumbnail_asset_id = gen_random_uuid() WHERE id = $1`, [kit])).rejects.toThrow();
      await db.query(`DELETE FROM assets WHERE id = $1`, [thumb]);
      expect((await db.query(`SELECT thumbnail_asset_id FROM brand_kits WHERE id = $1`, [kit])).rows[0].thumbnail_asset_id).toBeNull();
      await db.end();
    } finally {
      const a2 = new PgClient({ connectionString: adminUrl });
      await a2.connect();
      await a2.query(`DROP DATABASE IF EXISTS ${live}`);
      await a2.end();
    }
  });

  it('0033 adds nullable brand_kits.title / description (null for every existing kit), accepts the old insert shape, and is re-runnable', async () => {
    const live = `sb_mig_${Date.now()}_kt`;
    const a = new PgClient({ connectionString: adminUrl });
    await a.connect();
    await a.query(`CREATE DATABASE ${live}`);
    await a.end();
    try {
      const url = urlFor(live);
      await runMigrations(url, { upTo: '0032', quiet: true });
      const db = new PgClient({ connectionString: url });
      await db.connect();
      // Production before 0033: a default kit and a plain one, no text columns yet.
      const acct = (await db.query(`INSERT INTO accounts (name, api_key_hash, current_tier, included_hours_per_month) VALUES ('kit-text-acct', 'hkt', 'pro', 30) RETURNING id`)).rows[0].id;
      const kit = (await db.query(`INSERT INTO brand_kits (account_id, name, is_default) VALUES ($1, 'Main', true) RETURNING id`, [acct])).rows[0].id;
      await expect(db.query(`SELECT title FROM brand_kits`)).rejects.toThrow();

      await runMigrations(url, { quiet: true });
      await runMigrations(url, { quiet: true }); // re-run: no-op
      await db.query(`DELETE FROM schema_migrations WHERE filename LIKE '0033%'`);
      await runMigrations(url, { quiet: true }); // forced re-apply: IF NOT EXISTS keeps it fine

      // The existing kit is unchanged and has no default text.
      expect((await db.query(`SELECT name, is_default, title, description FROM brand_kits WHERE id = $1`, [kit])).rows[0]).toEqual({ name: 'Main', is_default: true, title: null, description: null });
      // The old release's insert shape (no text columns) still works, and the new columns hold the API limits.
      await db.query(`INSERT INTO brand_kits (account_id, name) VALUES ($1, 'Old shape')`, [acct]);
      await db.query(`UPDATE brand_kits SET title = $2, description = $3 WHERE id = $1`, [kit, 'x'.repeat(200), 'y'.repeat(5000)]);
      expect((await db.query(`SELECT length(title) AS t, length(description) AS d FROM brand_kits WHERE id = $1`, [kit])).rows[0]).toEqual({ t: 200, d: 5000 });
      await expect(db.query(`UPDATE brand_kits SET title = $2 WHERE id = $1`, [kit, 'x'.repeat(201)])).rejects.toThrow(); // varchar(200)
      await db.end();
    } finally {
      const a2 = new PgClient({ connectionString: adminUrl });
      await a2.connect();
      await a2.query(`DROP DATABASE IF EXISTS ${live}`);
      await a2.end();
    }
  });
  it('0034 adds the brand kit clock columns with defaults (off) to every existing kit, accepts the old insert shape, enforces the allowed values, and is re-runnable', async () => {
    const live = `sb_mig_${Date.now()}_kc`;
    const a = new PgClient({ connectionString: adminUrl });
    await a.connect();
    await a.query(`CREATE DATABASE ${live}`);
    await a.end();
    try {
      const url = urlFor(live);
      await runMigrations(url, { upTo: '0033', quiet: true });
      const db = new PgClient({ connectionString: url });
      await db.connect();
      // Production before 0034: a default kit and a plain one, no clock columns yet.
      const acct = (await db.query(`INSERT INTO accounts (name, api_key_hash, current_tier, included_hours_per_month) VALUES ('kit-clock-acct', 'hkc', 'pro', 30) RETURNING id`)).rows[0].id;
      const kit = (await db.query(`INSERT INTO brand_kits (account_id, name, logo_position, logo_size, is_default) VALUES ($1, 'Main', 'right', 120, true) RETURNING id`, [acct])).rows[0].id;
      await expect(db.query(`SELECT clock_enabled FROM brand_kits`)).rejects.toThrow();

      await runMigrations(url, { quiet: true });
      await runMigrations(url, { quiet: true }); // re-run: no-op
      await db.query(`DELETE FROM schema_migrations WHERE filename LIKE '0034%'`);
      await runMigrations(url, { quiet: true }); // forced re-apply: IF NOT EXISTS / DROP IF EXISTS keep it fine

      // The existing kit keeps everything it had and gets the clock defaults: off, top right, 12 hour, date on, no seconds, device zone, medium (stored by 0034; 0035 only changes the default of new rows).
      expect((await db.query(`SELECT name, logo_position, logo_size, is_default, clock_enabled, clock_position, clock_format, clock_show_date, clock_show_seconds, clock_timezone, clock_size FROM brand_kits WHERE id = $1`, [kit])).rows[0]).toEqual({
        name: 'Main', logo_position: 'right', logo_size: 120, is_default: true,
        clock_enabled: false, clock_position: 'top_right', clock_format: '12h', clock_show_date: true, clock_show_seconds: false, clock_timezone: null, clock_size: 'medium',
      });
      // The old release's insert shape (no clock columns) still works and gets the same defaults.
      const old = (await db.query(`INSERT INTO brand_kits (account_id, name) VALUES ($1, 'Old shape') RETURNING clock_enabled, clock_size`, [acct])).rows[0];
      expect(old).toEqual({ clock_enabled: false, clock_size: 'small' }); // 0035 made the default for new rows 'small'
      // Valid values store; the database refuses anything else (the API validates first, the CHECKs are the safety net).
      await db.query(`UPDATE brand_kits SET clock_enabled = true, clock_position = 'bottom_left', clock_format = '24h', clock_size = 'large', clock_timezone = 'Asia/Kolkata' WHERE id = $1`, [kit]);
      expect((await db.query(`SELECT clock_position, clock_format, clock_size, clock_timezone FROM brand_kits WHERE id = $1`, [kit])).rows[0]).toEqual({ clock_position: 'bottom_left', clock_format: '24h', clock_size: 'large', clock_timezone: 'Asia/Kolkata' });
      await expect(db.query(`UPDATE brand_kits SET clock_position = 'middle' WHERE id = $1`, [kit])).rejects.toThrow();
      await expect(db.query(`UPDATE brand_kits SET clock_format = '36h' WHERE id = $1`, [kit])).rejects.toThrow();
      await expect(db.query(`UPDATE brand_kits SET clock_size = 'huge' WHERE id = $1`, [kit])).rejects.toThrow();
      await expect(db.query(`UPDATE brand_kits SET clock_timezone = $2 WHERE id = $1`, [kit, 'x'.repeat(65)])).rejects.toThrow(); // varchar(64)
      await expect(db.query(`UPDATE brand_kits SET clock_enabled = NULL WHERE id = $1`, [kit])).rejects.toThrow(); // NOT NULL
      await db.end();
    } finally {
      const a2 = new PgClient({ connectionString: adminUrl });
      await a2.connect();
      await a2.query(`DROP DATABASE IF EXISTS ${live}`);
      await a2.end();
    }
  });
  it('0035 adds clock_style (text) and clock_alternate (true), makes new kits small, keeps existing kits as they were, enforces the styles, and is re-runnable', async () => {
    const live = `sb_mig_${Date.now()}_kcs`;
    const a = new PgClient({ connectionString: adminUrl });
    await a.connect();
    await a.query(`CREATE DATABASE ${live}`);
    await a.end();
    try {
      const url = urlFor(live);
      await runMigrations(url, { upTo: '0034', quiet: true });
      const db = new PgClient({ connectionString: url });
      await db.connect();
      const acct = (await db.query(`INSERT INTO accounts (name, api_key_hash, current_tier, included_hours_per_month) VALUES ('kit-clock-style-acct', 'hkcs', 'pro', 30) RETURNING id`)).rows[0].id;
      // A kit that already has the first-release clock (medium pill-era settings).
      const kit = (await db.query(`INSERT INTO brand_kits (account_id, name, clock_enabled, clock_size, clock_position) VALUES ($1, 'Clocked', true, 'large', 'bottom_left') RETURNING id`, [acct])).rows[0].id;
      await expect(db.query(`SELECT clock_style FROM brand_kits`)).rejects.toThrow();

      await runMigrations(url, { quiet: true });
      await runMigrations(url, { quiet: true }); // no-op
      await db.query(`DELETE FROM schema_migrations WHERE filename LIKE '0035%'`);
      await runMigrations(url, { quiet: true }); // forced re-apply stays fine

      // Existing kit: its own clock settings are untouched, and it gets the new columns' defaults.
      expect((await db.query(`SELECT clock_enabled, clock_size, clock_position, clock_style, clock_alternate FROM brand_kits WHERE id = $1`, [kit])).rows[0]).toEqual({
        clock_enabled: true, clock_size: 'large', clock_position: 'bottom_left', clock_style: 'text', clock_alternate: true,
      });
      // A kit inserted the old way (no new columns) gets the compact defaults.
      const old = (await db.query(`INSERT INTO brand_kits (account_id, name) VALUES ($1, 'Old shape') RETURNING clock_size, clock_style, clock_alternate`, [acct])).rows[0];
      expect(old).toEqual({ clock_size: 'small', clock_style: 'text', clock_alternate: true });
      await db.query(`UPDATE brand_kits SET clock_style = 'pill', clock_alternate = false WHERE id = $1`, [kit]);
      expect((await db.query(`SELECT clock_style, clock_alternate FROM brand_kits WHERE id = $1`, [kit])).rows[0]).toEqual({ clock_style: 'pill', clock_alternate: false });
      await expect(db.query(`UPDATE brand_kits SET clock_style = 'box' WHERE id = $1`, [kit])).rejects.toThrow();
      await expect(db.query(`UPDATE brand_kits SET clock_style = NULL WHERE id = $1`, [kit])).rejects.toThrow();
      await expect(db.query(`UPDATE brand_kits SET clock_alternate = NULL WHERE id = $1`, [kit])).rejects.toThrow();
      await db.end();
    } finally {
      const a2 = new PgClient({ connectionString: adminUrl });
      await a2.connect();
      await a2.query(`DROP DATABASE IF EXISTS ${live}`);
      await a2.end();
    }
  });

  it('0036 adds impersonation_sessions next to existing users and sessions without touching them, allows one active session per admin, and is re-runnable', async () => {
    const live = `sb_mig_${Date.now()}_imp`;
    const a = new PgClient({ connectionString: adminUrl });
    await a.connect();
    await a.query(`CREATE DATABASE ${live}`);
    await a.end();
    try {
      const url = urlFor(live);
      await runMigrations(url, { upTo: '0035', quiet: true });
      const db = new PgClient({ connectionString: url });
      await db.connect();
      const accA = (await db.query(`INSERT INTO accounts (name, api_key_hash, current_tier, included_hours_per_month) VALUES ('imp-admin-acct', 'himp1', 'free', 2) RETURNING id`)).rows[0].id;
      const accT = (await db.query(`INSERT INTO accounts (name, api_key_hash, current_tier, included_hours_per_month) VALUES ('imp-target-acct', 'himp2', 'pro', 30) RETURNING id`)).rows[0].id;
      const admin = (await db.query(`INSERT INTO users (email, account_id, role) VALUES ('imp-admin@test.dev', $1, 'superadmin') RETURNING id`, [accA])).rows[0].id;
      const target = (await db.query(`INSERT INTO users (email, account_id, role) VALUES ('imp-target@test.dev', $1, 'user') RETURNING id`, [accT])).rows[0].id;
      const sess = (await db.query(`INSERT INTO user_sessions (user_id, token_hash, expires_at) VALUES ($1, 'hash-imp', now() + interval '1 day') RETURNING id`, [admin])).rows[0].id;
      await expect(db.query(`SELECT 1 FROM impersonation_sessions`)).rejects.toThrow();

      await runMigrations(url, { quiet: true });
      await runMigrations(url, { quiet: true }); // no-op
      await db.query(`DELETE FROM schema_migrations WHERE filename LIKE '0036%'`);
      await runMigrations(url, { quiet: true }); // forced re-apply stays fine

      // Nothing that existed changed.
      expect((await db.query(`SELECT count(*)::int AS n FROM users`)).rows[0].n).toBe(2);
      expect((await db.query(`SELECT count(*)::int AS n FROM user_sessions`)).rows[0].n).toBe(1);
      expect((await db.query(`SELECT count(*)::int AS n FROM impersonation_sessions`)).rows[0].n).toBe(0);

      const insert = (mode: string, extra = 'NULL') =>
        db.query(
          `INSERT INTO impersonation_sessions (admin_user_id, admin_session_id, target_user_id, target_account_id, mode, expires_at, ended_at)
           VALUES ($1, $2, $3, $4, $5, now() + interval '30 minutes', ${extra}) RETURNING id`,
          [admin, sess, target, accT, mode],
        );
      await expect(insert('root')).rejects.toThrow(); // mode is view | act
      const first = (await insert('view')).rows[0].id;
      await expect(insert('act')).rejects.toThrow(); // one ACTIVE session per admin
      await db.query(`UPDATE impersonation_sessions SET ended_at = now(), end_reason = 'exit' WHERE id = $1`, [first]);
      await insert('act'); // ended ones are history, a new one is fine
      expect((await db.query(`SELECT count(*)::int AS n FROM impersonation_sessions WHERE admin_user_id = $1`, [admin])).rows[0].n).toBe(2);
      await expect(db.query(`UPDATE impersonation_sessions SET reason = $1`, ['x'.repeat(201)])).rejects.toThrow();
      // History survives deletion of the people in it: the references go to NULL, the copied facts stay.
      await db.query(`UPDATE impersonation_sessions SET admin_email = 'imp-admin@test.dev', target_email = 'imp-target@test.dev', target_account_name = 'imp-target-acct'`);
      await db.query(`DELETE FROM user_sessions WHERE id = $1`, [sess]);
      await db.query(`DELETE FROM users WHERE id = $1`, [target]);
      const kept = (await db.query(`SELECT admin_user_id, admin_session_id, target_user_id, target_email FROM impersonation_sessions`)).rows;
      expect(kept).toHaveLength(2);
      for (const r of kept) expect(r).toMatchObject({ admin_user_id: admin, admin_session_id: null, target_user_id: null, target_email: 'imp-target@test.dev' });
      await db.end();
    } finally {
      const a2 = new PgClient({ connectionString: adminUrl });
      await a2.connect();
      await a2.query(`DROP DATABASE IF EXISTS ${live}`);
      await a2.end();
    }
  });
  it('0037 adds brand_kit_ads.position (0 for every existing ad), allows up to five ads per placement, keeps old-release inserts working, and is re-runnable', async () => {
    const live = `sb_mig_${Date.now()}_seq`;
    const a = new PgClient({ connectionString: adminUrl });
    await a.connect();
    await a.query(`CREATE DATABASE ${live}`);
    await a.end();
    try {
      const url = urlFor(live);
      await runMigrations(url, { upTo: '0036', quiet: true });
      const db = new PgClient({ connectionString: url });
      await db.connect();
      // Production before 0037: a kit with a frame in both orientations and a lower third (one ad per placement).
      const acct = (await db.query(`INSERT INTO accounts (name, api_key_hash, current_tier, included_hours_per_month) VALUES ('seq-acct', 'hseq', 'pro', 30) RETURNING id`)).rows[0].id;
      const ad = (await db.query(`INSERT INTO assets (account_id, kind, name, content_type, size_bytes, width, height, storage_key) VALUES ($1, 'ad', 'ad', 'image/png', 10, 1, 1, 'seq1') RETURNING id`, [acct])).rows[0].id;
      const kit = (await db.query(`INSERT INTO brand_kits (account_id, name, is_default) VALUES ($1, 'Main', true) RETURNING id`, [acct])).rows[0].id;
      await db.query(
        `INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id, orientation, mode, show_sec, every_sec) VALUES ($1, 'l_shape', $2, 'landscape', 'interval', 15, 180), ($1, 'l_shape', $2, 'portrait', 'continuous', NULL, NULL), ($1, 'lower_third', $2, 'landscape', 'continuous', NULL, NULL)`,
        [kit, ad],
      );
      await expect(db.query(`SELECT position FROM brand_kit_ads`)).rejects.toThrow(); // column not there yet

      await runMigrations(url, { quiet: true });
      await runMigrations(url, { quiet: true }); // no-op
      await db.query(`DELETE FROM schema_migrations WHERE filename LIKE '0037%'`);
      await runMigrations(url, { quiet: true }); // forced re-apply stays fine

      // Every existing ad is position 0 and otherwise unchanged.
      const rows = (await db.query(`SELECT placement, orientation, position, mode, show_sec, every_sec FROM brand_kit_ads WHERE brand_kit_id = $1 ORDER BY orientation COLLATE "C", placement COLLATE "C"`, [kit])).rows;
      expect(rows).toEqual([
        { placement: 'l_shape', orientation: 'landscape', position: 0, mode: 'interval', show_sec: 15, every_sec: 180 },
        { placement: 'lower_third', orientation: 'landscape', position: 0, mode: 'continuous', show_sec: null, every_sec: null },
        { placement: 'l_shape', orientation: 'portrait', position: 0, mode: 'continuous', show_sec: null, every_sec: null },
      ]);
      // The old release's insert shape (no position column) still works and still lands on position 0 ...
      await db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id) VALUES ($1, 'side_third', $2)`, [kit, ad]);
      // ... and it can never create two ads for one place: the key is (kit, orientation, placement, position).
      await expect(db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id) VALUES ($1, 'side_third', $2)`, [kit, ad])).rejects.toThrow();
      // New: positions 1..4 of the same placement are allowed; 5 and duplicates are not.
      for (let pos = 1; pos <= 4; pos++) await db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id, position) VALUES ($1, 'l_shape', $2, $3)`, [kit, ad, pos]);
      await expect(db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id, position) VALUES ($1, 'l_shape', $2, 5)`, [kit, ad])).rejects.toThrow();
      await expect(db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id, position) VALUES ($1, 'l_shape', $2, 2)`, [kit, ad])).rejects.toThrow();
      await expect(db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id, position) VALUES ($1, 'l_shape', $2, -1)`, [kit, ad])).rejects.toThrow();
      // The same position in the other orientation is a different ad.
      await db.query(`INSERT INTO brand_kit_ads (brand_kit_id, placement, asset_id, orientation, position) VALUES ($1, 'l_shape', $2, 'portrait', 1)`, [kit, ad]);
      // Deleting the kit removes the whole sequence; the file is free again.
      await db.query(`DELETE FROM brand_kits WHERE id = $1`, [kit]);
      expect((await db.query(`SELECT count(*)::int AS n FROM brand_kit_ads`)).rows[0].n).toBe(0);
      await db.end();
    } finally {
      const a2 = new PgClient({ connectionString: adminUrl });
      await a2.connect();
      await a2.query(`DROP DATABASE IF EXISTS ${live}`);
      await a2.end();
    }
  });
  it('0038 adds live_streams.record_only (false for every existing stream), keeps old-release inserts working, and is re-runnable', async () => {
    const live = `sb_mig_${Date.now()}_rec`;
    const a = new PgClient({ connectionString: adminUrl });
    await a.connect();
    await a.query(`CREATE DATABASE ${live}`);
    await a.end();
    try {
      const url = urlFor(live);
      await runMigrations(url, { upTo: '0037', quiet: true });
      const db = new PgClient({ connectionString: url });
      await db.connect();
      // Production before 0038: a finished stream and a live one.
      const acct = (await db.query(`INSERT INTO accounts (name, api_key_hash, current_tier, included_hours_per_month) VALUES ('rec-acct', 'hrec', 'pro', 30) RETURNING id`)).rows[0].id;
      await db.query(`INSERT INTO live_streams (account_id, title, status) VALUES ($1, 'old ended', 'ended'), ($1, 'old live', 'live')`, [acct]);
      await expect(db.query(`SELECT record_only FROM live_streams`)).rejects.toThrow(); // column not there yet

      await runMigrations(url, { quiet: true });
      await runMigrations(url, { quiet: true }); // no-op
      await db.query(`DELETE FROM schema_migrations WHERE filename LIKE '0038%'`);
      await runMigrations(url, { quiet: true }); // forced re-apply stays fine

      // Every existing stream is an ordinary one.
      const rows = (await db.query(`SELECT title, status, record_only FROM live_streams ORDER BY title`)).rows;
      expect(rows).toEqual([
        { title: 'old ended', status: 'ended', record_only: false },
        { title: 'old live', status: 'live', record_only: false },
      ]);
      // The previous release's insert (no record_only column) still works and lands as false.
      await db.query(`INSERT INTO live_streams (account_id, title, status) VALUES ($1, 'old release', 'scheduled')`, [acct]);
      expect((await db.query(`SELECT record_only FROM live_streams WHERE title = 'old release'`)).rows[0].record_only).toBe(false);
      await db.end();
    } finally {
      const a2 = new PgClient({ connectionString: adminUrl });
      await a2.connect();
      await a2.query(`DROP DATABASE IF EXISTS ${live}`);
      await a2.end();
    }
  });
});
