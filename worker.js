const COC_API = "https://cocproxy.royaleapi.dev/v1";

const ALLOWED_ORIGIN =
  "https://mujib-syarif.github.io";

/* =========================================================
   CORS
========================================================= */

function corsHeaders(request) {
  const origin =
    request.headers.get("Origin") || "";

  return {
    "Access-Control-Allow-Origin":
      origin === ALLOWED_ORIGIN
        ? origin
        : ALLOWED_ORIGIN,

    "Access-Control-Allow-Methods":
      "GET, OPTIONS",

    "Access-Control-Allow-Headers":
      "Content-Type",

    "Access-Control-Max-Age":
      "86400"
  };
}


/* =========================================================
   RESPONSE
========================================================= */

function json(data, request, status = 200, extraHeaders = {}) {
  return new Response(
    JSON.stringify(data),
    {
      status,
      headers: {
        ...corsHeaders(request),
        "Content-Type":
          "application/json; charset=utf-8",
        "Cache-Control":
          "no-store",
        ...extraHeaders
      }
    }
  );
}


function errorResponse(
  request,
  message,
  status = 400,
  code = null,
  extraHeaders = {}
) {
  return json(
    {
      ok: false,
      ...(code ? { code } : {}),
      error: message
    },
    request,
    status,
    extraHeaders
  );
}

const LOCAL_RATE_LIMITS = new Map();
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 30;

/*
 * Prefer a Cloudflare Rate Limiting binding named API_RATE_LIMITER.
 * The in-isolate fallback is only a best-effort safety net; it is not
 * globally consistent across Worker isolates.
 */
async function isRateLimited(request, env) {
  const ip =
    request.headers.get("CF-Connecting-IP") || "unknown";

  if (
    env.API_RATE_LIMITER &&
    typeof env.API_RATE_LIMITER.limit === "function"
  ) {
    const result =
      await env.API_RATE_LIMITER.limit({ key: ip });

    return !result.success;
  }

  const now = Date.now();
  const current = LOCAL_RATE_LIMITS.get(ip);

  if (!current || now - current.startedAt >= RATE_LIMIT_WINDOW_MS) {
    LOCAL_RATE_LIMITS.set(ip, {
      startedAt: now,
      count: 1
    });
    return false;
  }

  current.count += 1;

  if (LOCAL_RATE_LIMITS.size > 5000) {
    for (const [key, value] of LOCAL_RATE_LIMITS) {
      if (now - value.startedAt >= RATE_LIMIT_WINDOW_MS) {
        LOCAL_RATE_LIMITS.delete(key);
      }
    }
  }

  return current.count > RATE_LIMIT_MAX_REQUESTS;
}

async function cachedJson(request, cacheKey, ttlSeconds, loader) {
  const cache =
    typeof caches !== "undefined"
      ? caches.default
      : null;

  if (!cache) {
    return loader();
  }

  const keyUrl = new URL(cacheKey, request.url);
  const cacheRequest = new Request(keyUrl.toString(), {
    method: "GET"
  });

  try {
    const cached = await cache.match(cacheRequest);
    if (cached) {
      return cached;
    }
  } catch {
    // Cache failures must never break the API request.
  }

  const response = await loader();

  if (!response.ok) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.set(
    "Cache-Control",
    `public, max-age=0, s-maxage=${ttlSeconds}`
  );

  const cacheable = new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers
  });

  try {
    await cache.put(cacheRequest, cacheable.clone());
  } catch {
    // Continue serving the successful API response if cache write fails.
  }

  return cacheable;
}

function apiErrorResponse(request, error, resourceLabel) {
  const status = Number(error && error.status) || 0;

  if (status === 403) {
    return errorResponse(
      request,
      `Akses ke data ${resourceLabel.toLowerCase()} ditolak oleh API Clash of Clans. Periksa izin dan konfigurasi API.`,
      403,
      "private"
    );
  }

  if (status === 404) {
    return errorResponse(
      request,
      `${resourceLabel} tidak ditemukan. Periksa tag yang dimasukkan.`,
      404,
      "notFound"
    );
  }

  if (status === 429) {
    return errorResponse(
      request,
      "Batas permintaan API Clash of Clans tercapai. Coba lagi sebentar.",
      429,
      "upstreamRateLimited",
      { "Retry-After": "30" }
    );
  }

  if (status === 401) {
    return errorResponse(
      request,
      "Autentikasi API Clash of Clans gagal. Periksa konfigurasi token di Worker.",
      502,
      "upstreamAuthError"
    );
  }

  return errorResponse(
    request,
    "Layanan Clash of Clans sedang bermasalah. Coba lagi beberapa saat.",
    503,
    "upstreamUnavailable",
    { "Retry-After": "30" }
  );
}


/* =========================================================
   HELPERS
========================================================= */

function firstValue(...values) {
  for (const value of values) {
    if (
      value !== undefined &&
      value !== null &&
      value !== ""
    ) {
      return value;
    }
  }

  return null;
}


function number(value) {
  const n = Number(value);

  return Number.isFinite(n)
    ? n
    : 0;
}


// Preserve unavailable API counters as null instead of treating them as zero.
function nullableNumber(value) {
  if (value === undefined || value === null || value === "") {
    return null;
  }

  const n = Number(value);

  return Number.isFinite(n)
    ? n
    : null;
}


function cleanTag(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/^%23/, "#")
    .replace(/^#?/, "#");
}


function encodedTag(tag) {
  return encodeURIComponent(
    cleanTag(tag)
  );
}


function isRealWarTag(tag) {
  if (!tag) return false;

  return (
    tag !== "#0" &&
    tag !== "0" &&
    !tag.startsWith("#0")
  );
}


function normalizeBadge(source) {
  if (!source) {
    return {};
  }

  if (source.badgeUrls) {
    return source.badgeUrls;
  }

  if (
    source.badge &&
    typeof source.badge === "object"
  ) {
    return (
      source.badge.iconUrls ||
      source.badge
    );
  }

  return {};
}


/* =========================================================
   TOWN HALL
========================================================= */

function townHallBreakdown(
  members = []
) {
  const result = {};

  // TH19 is supported; keep this range aligned with the current game cap.
  for (let i = 1; i <= 19; i++) {
    result[String(i)] = 0;
  }

  for (const member of members) {
    const th = number(
      firstValue(
        member.townHallLevel,
        member.townhallLevel,
        member.townHall
      )
    );

    if (th >= 1 && th <= 19) {
      result[String(th)]++;
    }
  }

  return result;
}


/* =========================================================
   PLAYER NORMALIZER
========================================================= */

function normalizePlayer(player) {
  if (!player) {
    return null;
  }

  const heroes = Array.isArray(
    player.heroes
  )
    ? player.heroes.map(hero => ({
        name: hero.name,
        level: number(hero.level),
        levelKnown:
          hero.level !== undefined &&
          hero.level !== null &&
          hero.level !== '',
        maxLevel: number(
          firstValue(
            hero.maxLevel,
            hero.maxLevelForTownHall
          )
        ),
        village:
          firstValue(
            hero.village,
            hero.villageType
          ),
        equipment:
          Array.isArray(hero.equipment)
            ? hero.equipment
            : []
      }))
    : [];

  const heroEquipment =
    Array.isArray(player.heroEquipment)
      ? player.heroEquipment.map(item => ({
          name: item.name,
          level: number(item.level),
          levelKnown:
            item.level !== undefined &&
            item.level !== null &&
            item.level !== '',
          maxLevel: number(
            firstValue(
              item.maxLevel,
              item.maxLevelForTownHall
            )
          ),
          hero:
            firstValue(
              item.hero,
              item.heroName
            ),
          village:
            firstValue(
              item.village,
              item.villageType
            )
        }))
      : [];

  return {
    tag: player.tag,
    name: player.name,

    townHallLevel:
      number(player.townHallLevel),

    expLevel:
      number(player.expLevel),

    trophies:
      number(player.trophies),

    bestTrophies:
      number(player.bestTrophies),

    warStars:
      number(player.warStars),

    attackWins:
      number(player.attackWins),

    defenseWins:
      number(player.defenseWins),

    donations:
      number(player.donations),

    donationsReceived:
      number(player.donationsReceived),

    clanRank:
      number(player.clanRank),

    previousClanRank:
      number(player.previousClanRank),

    role:
      player.role || null,

    roleName:
      normalizeRole(player.role),

    clan:
      player.clan
        ? {
            tag: player.clan.tag,
            name: player.clan.name,
            clanLevel:
              number(
                player.clan.clanLevel
              ),
            badgeUrls:
              normalizeBadge(
                player.clan
              )
          }
        : null,

    builderBaseTrophies:
      number(
        firstValue(
          player.builderBaseTrophies,
          player.versusTrophies
        )
      ),

    league:
      player.league || null,

    leagueTier:
      firstValue(
        player.leagueTier,
        player.rankedLeague,
        null
      ),

    builderBaseLeague:
      player.builderBaseLeague || null,

    heroes,

    heroEquipment
  };
}


/* =========================================================
   ROLE
========================================================= */

function normalizeRole(role) {
  const value =
    String(role || "")
      .toLowerCase();

  if (value === "leader") {
    return "Leader";
  }

  if (
    value === "coleader" ||
    value === "co-leader"
  ) {
    return "Co-Leader";
  }

  if (
    value === "admin" ||
    value === "elder"
  ) {
    return "Elder";
  }

  return "Member";
}


/* =========================================================
   CWL CLAN NORMALIZER
   Roster = daftar pemain yang didaftarkan untuk CWL.
   Member clan saat ini (memberList dari /clans) SENGAJA
   tidak dipakai, karena bisa berubah selama CWL.
========================================================= */

function normalizeCWLClan(
  clan,
  roster = []
) {
  if (!clan) {
    return null;
  }

  const cwlRoster =
    Array.isArray(roster)
      ? roster
      : [];

  const breakdown =
    townHallBreakdown(
      cwlRoster
    );

  return {
    tag: clan.tag,
    name: clan.name,

    clanLevel:
      number(clan.clanLevel),

    members:
      cwlRoster.length,

    memberList:
      cwlRoster,

    badgeUrls:
      normalizeBadge(clan),

    description:
      clan.description || "",

    clanPoints:
      number(clan.clanPoints),

    clanCapitalPoints:
      number(clan.clanCapitalPoints),

    warWins:
      number(clan.warWins),

    warWinStreak:
      clan.warWinStreak === undefined || clan.warWinStreak === null
        ? null
        : number(clan.warWinStreak),

    warLosses:
      number(clan.warLosses),

    warTies:
      number(clan.warTies),

    isWarLogPublic:
      Boolean(clan.isWarLogPublic),

    warLeague:
      clan.warLeague || null,

    type:
      clan.type || null,

    location:
      clan.location || null,

    chatLanguage:
      clan.chatLanguage || null,

    cwlRoster,

    cwlRosterSize:
      cwlRoster.length,

    townHallBreakdown:
      breakdown,

    cwlTownHallBreakdown:
      breakdown
  };
}


/* =========================================================
   MEMBER NORMALIZER
========================================================= */

function normalizeMember(member) {
  if (!member) {
    return null;
  }

  return {
    tag: member.tag,
    name: member.name,

    townHallLevel:
      number(member.townHallLevel),

    expLevel:
      number(member.expLevel),

    trophies:
      number(member.trophies),

    builderBaseTrophies:
      number(
        firstValue(
          member.builderBaseTrophies,
          member.versusTrophies
        )
      ),

    clanRank:
      number(member.clanRank),

    previousClanRank:
      number(member.previousClanRank),

    role:
      member.role || null,

    roleName:
      normalizeRole(member.role),

    donations:
      number(member.donations),

    donationsReceived:
      number(
        member.donationsReceived
      ),

    // ClanMember schema does not provide warStars.
    // Keep it unavailable instead of fabricating a zero.
    warStars:
      nullableNumber(member.warStars),

    attackWins:
      number(member.attackWins),

    defenseWins:
      number(member.defenseWins)
  };
}
/* =========================================================
   CLAN NORMALIZER
========================================================= */

function normalizeClan(
  clan,
  cwlRoster = null
) {
  const memberList =
    Array.isArray(clan.memberList)
      ? clan.memberList
      : [];

  const roster =
    Array.isArray(cwlRoster)
      ? cwlRoster
      : [];

  const effectiveRoster =
    roster.length
      ? roster
      : memberList;

  return {
    tag: clan.tag,
    name: clan.name,

    clanLevel:
      number(clan.clanLevel),

    members:
      number(clan.members),

    memberList,

    badgeUrls:
      normalizeBadge(clan),

    description:
      clan.description || "",

    clanPoints:
      number(clan.clanPoints),

    clanCapitalPoints:
      number(clan.clanCapitalPoints),

    warWins:
      nullableNumber(clan.warWins),

    warWinStreak:
      nullableNumber(clan.warWinStreak),

    warLosses:
      nullableNumber(clan.warLosses),

    warTies:
      nullableNumber(clan.warTies),

    isWarLogPublic:
      Boolean(clan.isWarLogPublic),

    warLeague:
      clan.warLeague || null,

    type:
      clan.type || null,

    location:
      clan.location || null,

    chatLanguage:
      clan.chatLanguage || null,

    cwlRoster:
      effectiveRoster,

    cwlRosterSize:
      effectiveRoster.length,

    townHallBreakdown:
      townHallBreakdown(
        effectiveRoster
      ),

    cwlTownHallBreakdown:
      townHallBreakdown(
        effectiveRoster
      )
  };
}



/* =========================================================
   WAR SIDE
========================================================= */

function normalizeWarSide(
  side
) {
  if (!side) {
    return null;
  }

  return {
    tag:
      side.tag,

    name:
      side.name,

    clanLevel:
      number(side.clanLevel),

    stars:
      number(
        firstValue(
          side.stars,
          side.clanStars
        )
      ),

    destructionPercentage:
      number(
        firstValue(
          side.destructionPercentage,
          side.destruction
        )
      ),

    members:
      Array.isArray(side.members)
        ? side.members
        : [],

    attacks:
      Array.isArray(side.attacks)
        ? side.attacks
        : [],

    badgeUrls:
      normalizeBadge(side)
  };
}


/* =========================================================
   WAR
========================================================= */

function normalizeWar(
  war,
  wantedTag = null
) {
  if (!war) {
    return null;
  }

  const wanted =
    wantedTag
      ? cleanTag(wantedTag)
      : null;

  const clan =
    war.clan || null;

  const opponent =
    war.opponent || null;

  let target = null;
  let enemy = null;

  if (clan && opponent) {
    const clanTag =
      cleanTag(clan.tag);

    const opponentTag =
      cleanTag(opponent.tag);

    /*
     * Kalau clan yang dicari berada
     * di sisi opponent, balik target/enemy.
     */

    if (
      wanted &&
      opponentTag === wanted
    ) {
      target =
        normalizeWarSide(
          opponent
        );

      enemy =
        normalizeWarSide(
          clan
        );
    }

    /*
     * Normal:
     * clan = target
     * opponent = enemy
     */

    else if (
      !wanted ||
      clanTag === wanted
    ) {
      target =
        normalizeWarSide(
          clan
        );

      enemy =
        normalizeWarSide(
          opponent
        );
    }

    /*
     * War tidak melibatkan
     * clan yang diminta.
     */

    else {
      return null;
    }
  }

  return {
    state:
      war.state || "unknown",

    teamSize:
      number(war.teamSize),

    preparationStartTime:
      war.preparationStartTime ||
      null,

    startTime:
      war.startTime ||
      null,

    endTime:
      war.endTime ||
      null,

    target,

    enemy,

    clans:
      target && enemy
        ? [target, enemy]
        : [],

    warTag:
      war.warTag || null
  };
}


/* =========================================================
   API FETCH
   - batas waktu per request
   - coba ulang otomatis kalau proxy sedang gangguan
   - "budget" membatasi jumlah request per kunjungan
     (Cloudflare membatasi jumlah subrequest)
========================================================= */

const TIMEOUT_MS = 7000;
const MAX_ATTEMPTS = 3;

const RETRY_STATUS =
  new Set([429, 500, 502, 503, 504, 525]);

const DOWN_STATUS =
  new Set([500, 502, 503, 504, 525]);

const DOWN_MESSAGE =
  "Server Clash of Clans sedang mengalami gangguan atau sedang down. Silakan coba lagi nanti 🙂";


function sleep(ms) {
  return new Promise(
    resolve => setTimeout(resolve, ms)
  );
}


function apiError(message, status) {
  const error = new Error(message);

  error.status = status;

  return error;
}


async function cocFetch(
  path,
  env,
  budget = null
) {
  const token =
    env.COC_API_TOKEN;

  if (!token) {
    throw apiError(
      "COC_API_TOKEN belum tersedia.",
      0
    );
  }

  let lastError = null;

  for (
    let attempt = 1;
    attempt <= MAX_ATTEMPTS;
    attempt++
  ) {
    if (budget) {
      if (budget.left <= 0) {
        throw lastError || apiError(
          "Terlalu banyak permintaan ke server Clash of Clans. Coba lagi sebentar lagi 🙂",
          0
        );
      }

      budget.left--;
    }

    const controller =
      new AbortController();

    const timer =
      setTimeout(
        () => controller.abort(),
        TIMEOUT_MS
      );

    let response;
    let text;

    try {
      response =
        await fetch(
          COC_API + path,
          {
            headers: {
              Authorization:
                `Bearer ${token}`,

              Accept:
                "application/json"
            },

            signal:
              controller.signal
          }
        );

      text =
        await response.text();
    } catch {
      lastError = apiError(
        DOWN_MESSAGE,
        0
      );

      if (attempt < MAX_ATTEMPTS) {
        await sleep(350 * attempt);
        continue;
      }

      throw lastError;
    } finally {
      clearTimeout(timer);
    }

    let data;

    try {
      data =
        JSON.parse(text);
    } catch {
      data = {
        message: text
      };
    }

    if (response.ok) {
      return data;
    }

    if (DOWN_STATUS.has(response.status)) {
      lastError = apiError(
        DOWN_MESSAGE,
        response.status
      );
    } else {
      lastError = apiError(
        `Clash of Clans API returned HTTP ${response.status}.`,
        response.status
      );
    }

    if (
      RETRY_STATUS.has(response.status) &&
      attempt < MAX_ATTEMPTS
    ) {
      await sleep(350 * attempt);
      continue;
    }

    throw lastError;
  }

  throw lastError || apiError(DOWN_MESSAGE, 0);
}


/* =========================================================
   PLAYER
========================================================= */

async function getPlayer(
  tag,
  env
) {
  const player =
    await cocFetch(
      `/players/${encodedTag(tag)}`,
      env
    );

  return normalizePlayer(
    player
  );
}


/* =========================================================
   CLAN
========================================================= */

async function getClan(
  tag,
  env,
  budget = null
) {
  const clan =
    await cocFetch(
      `/clans/${encodedTag(tag)}`,
      env,
      budget
    );

  return clan;
}


/* =========================================================
   CWL GROUP
========================================================= */

async function getLeagueGroup(
  tag,
  env,
  budget = null
) {
  return cocFetch(
    `/clans/${encodedTag(tag)}/currentwar/leaguegroup`,
    env,
    budget
  );
}


/* =========================================================
   CWL WAR
========================================================= */

async function getLeagueWar(
  warTag,
  env,
  wantedTag = null,
  budget = null
) {
  if (!isRealWarTag(warTag)) {
    return null;
  }

  try {
    const war =
      await cocFetch(
        `/clanwarleagues/wars/${encodedTag(warTag)}`,
        env,
        budget
      );

    const normalized =
      normalizeWar(
        war,
        wantedTag
      );

    if (
      normalized &&
      !normalized.warTag
    ) {
      normalized.warTag =
        cleanTag(warTag);
    }

    return normalized;
  } catch (error) {
    return {
      warTag:
        cleanTag(warTag),

      error:
        error instanceof Error
          ? error.message
          : String(error),

      unavailable:
        true
    };
  }
}


/* =========================================================
   CWL ROSTER ASLI (dari leaguegroup)
   Daftar pemain yang didaftarkan tiap clan saat CWL
   dimulai. Ini BUKAN member clan saat ini.
========================================================= */

function buildLeagueRosters(
  leagueGroup
) {
  const result = {};

  if (
    !leagueGroup ||
    !Array.isArray(
      leagueGroup.clans
    )
  ) {
    return result;
  }

  for (
    const leagueClan
    of leagueGroup.clans
  ) {
    const tag =
      cleanTag(
        leagueClan.tag
      );

    const members =
      Array.isArray(
        leagueClan.members
      )
        ? leagueClan.members
        : [];

    result[tag] =
      members
        .filter(Boolean)
        .map(member => ({
          tag:
            member.tag,

          name:
            member.name,

          townHallLevel:
            number(
              firstValue(
                member.townHallLevel,
                member.townhallLevel
              )
            )
        }));
  }

  return result;
}


/* =========================================================
   KV HELPERS
========================================================= */

async function kvGet(
  env,
  key
) {
  if (!env.CWL_ROSTER) {
    return null;
  }

  try {
    return await env.CWL_ROSTER.get(
      key,
      "json"
    );
  } catch {
    return null;
  }
}


async function kvPut(
  env,
  key,
  value,
  options = undefined
) {
  if (!env.CWL_ROSTER) {
    return false;
  }

  try {
    await env.CWL_ROSTER.put(
      key,
      JSON.stringify(value),
      options
    );

    return true;
  } catch {
    return false;
  }
}


/* =========================================================
   CWL ROUND WAR TAGS
   Satu ronde CWL berisi beberapa warTag (4 war untuk
   8 clan). Ambil semuanya, bukan cuma yang pertama.
========================================================= */

function roundWarTagList(round) {
  const raw = [];

  if (Array.isArray(round?.warTags)) {
    raw.push(...round.warTags);
  }

  if (round?.warTag) {
    raw.push(round.warTag);
  }

  return [
    ...new Set(
      raw
        .filter(Boolean)
        .map(cleanTag)
        .filter(isRealWarTag)
    )
  ];
}


/* =========================================================
   CWL SEASON KEY
========================================================= */

function cwlSeasonKey(
  leagueGroup
) {
  if (!leagueGroup) {
    return "unknown";
  }

  const season =
    firstValue(
      leagueGroup.season,
      leagueGroup.seasonId,
      leagueGroup.id
    );

  if (season) {
    return String(season);
  }

  const clans =
    Array.isArray(
      leagueGroup.clans
    )
      ? leagueGroup.clans
      : [];

  const first =
    clans[0];

  return String(
    firstValue(
      first?.tag,
      "unknown"
    )
  );
}
/* =========================================================
   CWL DATA
========================================================= */

function emptyCwl(
  wantedTag,
  state
) {
  return {
    ok: true,

    tag: wantedTag,

    state:
      state || "notInWar",

    season: null,

    clans: [],

    selectedClan: null,

    rounds: [],

    completedRounds: 0,

    totalRounds: 0,

    hasWarData: false,

    rosterSource: "none",

    roster: [],

    rosterSize: 0,

    cwlRoster: [],

    cwlRosterSize: 0,

    cwlTownHallBreakdown:
      townHallBreakdown([])
  };
}


/*
 * Ambil war tiap ronde. Dalam satu ronde ada beberapa
 * warTag (4 war untuk 8 clan); dicari satu per satu
 * sampai ketemu war milik clan yang dicari, supaya
 * request ke proxy tidak berlebihan.
 */

async function loadRounds(
  leagueGroup,
  wantedTag,
  env,
  budget
) {
  const sourceRounds =
    Array.isArray(
      leagueGroup.rounds
    )
      ? leagueGroup.rounds
      : [];

  return Promise.all(
    sourceRounds.map(
      async (round, index) => {
        const tags =
          roundWarTagList(round);

        let war = null;
        let failed = 0;
        let lastError = null;

        for (const warTag of tags) {
          const result =
            await getLeagueWar(
              warTag,
              env,
              wantedTag,
              budget
            );

          if (!result) {
            continue;
          }

          if (result.unavailable) {
            failed++;
            lastError = result.error;
            continue;
          }

          war = result;
          break;
        }

        return {
          round:
            index + 1,

          warTag:
            war?.warTag ||
            tags[0] ||
            null,

          state:
            war?.state ||
            (
              failed
                ? "unavailable"
                : "notAvailable"
            ),

          available:
            !!war,

          unavailable:
            !war && failed > 0,

          error:
            !war && failed > 0
              ? lastError
              : null,

          war
        };
      }
    )
  );
}


function addWarMembers(
  target,
  side
) {
  if (!side?.tag) {
    return;
  }

  const tag =
    cleanTag(side.tag);

  target[tag] =
    target[tag] || {};

  for (
    const member
    of side.members || []
  ) {
    if (!member?.tag) {
      continue;
    }

    target[tag][member.tag] = {
      tag:
        member.tag,

      name:
        member.name,

      townHallLevel:
        number(
          firstValue(
            member.townhallLevel,
            member.townHallLevel
          )
        )
    };
  }
}


function rosterSignature(rosters) {
  return JSON.stringify(
    Object.keys(rosters)
      .sort()
      .map(tag => [
        tag,
        rosters[tag]
          .map(m => m.tag)
          .sort()
      ])
  );
}


async function getCWL(
  tag,
  env
) {
  const wantedTag =
    cleanTag(tag);

  if (wantedTag === "#") {
    throw new Error(
      "Clan tag tidak valid."
    );
  }

  const budget = {
    left: 40
  };


  /* =======================================================
     1. CURRENT CWL GROUP
  ======================================================= */

  let leagueGroup = null;

  try {
    leagueGroup =
      await getLeagueGroup(
        wantedTag,
        env,
        budget
      );
  } catch (error) {
    if (
      error &&
      error.status === 404
    ) {
      return emptyCwl(
        wantedTag,
        "notInWar"
      );
    }

    throw error;
  }

  if (
    !leagueGroup ||
    !Array.isArray(
      leagueGroup.clans
    ) ||
    !leagueGroup.clans.length
  ) {
    return emptyCwl(
      wantedTag,
      leagueGroup?.state
    );
  }

  const state =
    leagueGroup.state || null;

  const season =
    cwlSeasonKey(
      leagueGroup
    );

  /*
   * Roster yang didaftarkan untuk CWL, semua clan.
   */

  const leagueRosters =
    buildLeagueRosters(
      leagueGroup
    );

  /*
   * Key baru (cwl2) supaya snapshot lama yang
   * isinya member clan saat ini tidak terpakai.
   */

  const snapshotKey =
    `cwl2:${season}:${wantedTag}`;


  /* =======================================================
     2. PARALEL: snapshot KV, detail clan, war tiap ronde
  ======================================================= */

  const [
    snapshotRaw,
    detail,
    rounds
  ] = await Promise.all([
    kvGet(
      env,
      snapshotKey
    ),

    getClan(
      wantedTag,
      env,
      budget
    ).catch(() => null),

    loadRounds(
      leagueGroup,
      wantedTag,
      env,
      budget
    )
  ]);

  const snapshot =
    snapshotRaw &&
    typeof snapshotRaw === "object" &&
    !Array.isArray(snapshotRaw) &&
    snapshotRaw.rosters &&
    typeof snapshotRaw.rosters === "object"
      ? snapshotRaw
      : null;


  /* =======================================================
     3. SIMPAN SNAPSHOT (cadangan)
     Selama preparation boleh diperbarui. Setelah itu
     hanya ditulis kalau belum ada.
  ======================================================= */

  const freshRosters = {};

  for (
    const [clanTag, list]
    of Object.entries(leagueRosters)
  ) {
    if (list.length) {
      freshRosters[clanTag] = list;
    }
  }

  if (
    Object.keys(freshRosters).length
  ) {
    const isPreparation =
      String(state || "")
        .toLowerCase() ===
      "preparation";

    const needsWrite =
      !snapshot ||
      (
        isPreparation &&
        rosterSignature(freshRosters) !==
        rosterSignature(
          snapshot.rosters
        )
      );

    if (needsWrite) {
      await kvPut(
        env,
        snapshotKey,
        {
          v: 2,
          season,
          state,
          savedAt:
            new Date().toISOString(),
          rosters:
            freshRosters
        },
        {
          expirationTtl:
            60 * 24 * 60 * 60
        }
      );
    }
  }


  /* =======================================================
     4. ROSTER PER CLAN
     Urutan: leaguegroup -> snapshot -> data war
  ======================================================= */

  const warMembers = {};

  for (const round of rounds) {
    if (!round.war) {
      continue;
    }

    addWarMembers(
      warMembers,
      round.war.target
    );

    addWarMembers(
      warMembers,
      round.war.enemy
    );
  }

  function resolveRoster(clanTag) {
    const fromGroup =
      leagueRosters[clanTag];

    if (fromGroup?.length) {
      return {
        list: fromGroup,
        source: "leaguegroup"
      };
    }

    const fromSnapshot =
      snapshot?.rosters?.[clanTag];

    if (fromSnapshot?.length) {
      return {
        list: fromSnapshot,
        source: "snapshot"
      };
    }

    const fromWars =
      warMembers[clanTag]
        ? Object.values(
            warMembers[clanTag]
          )
        : [];

    if (fromWars.length) {
      return {
        list: fromWars,
        source: "wars"
      };
    }

    return {
      list: [],
      source: "none"
    };
  }


  /* =======================================================
     5. KUMPULKAN CLAN (8 clan CWL)
  ======================================================= */

  const entries = [];
  const seen = new Set();

  for (
    const leagueClan
    of leagueGroup.clans
  ) {
    const clanTag =
      cleanTag(
        leagueClan.tag
      );

    if (
      !clanTag ||
      seen.has(clanTag)
    ) {
      continue;
    }

    seen.add(clanTag);

    entries.push({
      tag: clanTag,
      base: leagueClan
    });
  }

  /*
   * Jaga-jaga: clan yang muncul di data war tapi
   * tidak ada di leaguegroup.
   */

  for (const round of rounds) {
    if (!round.war) {
      continue;
    }

    for (
      const side
      of [
        round.war.target,
        round.war.enemy
      ]
    ) {
      if (!side?.tag) {
        continue;
      }

      const clanTag =
        cleanTag(side.tag);

      if (seen.has(clanTag)) {
        continue;
      }

      seen.add(clanTag);

      entries.push({
        tag: clanTag,
        base: side
      });
    }
  }

  const normalizedClans =
    entries.map(
      ({ tag: clanTag, base }) => {
        const resolved =
          resolveRoster(clanTag);

        const source =
          clanTag === wantedTag &&
          detail
            ? {
                ...base,
                ...detail
              }
            : base;

        return {
          ...normalizeCWLClan(
            {
              ...source,
              tag: clanTag
            },
            resolved.list
          ),

          rosterSource:
            resolved.source
        };
      }
    );

  const selectedClan =
    normalizedClans.find(
      clan =>
        cleanTag(clan.tag) ===
        wantedTag
    ) || null;

  const wantedRoster =
    resolveRoster(wantedTag);


  /* =======================================================
     6. RESPONSE
  ======================================================= */

  const completedRounds =
    rounds.filter(
      round =>
        round.war &&
        round.war.state === "warEnded"
    ).length;

  const hasWarData =
    rounds.some(
      round => !!round.war
    );

  return {
    ok: true,

    tag:
      wantedTag,

    state,

    season,

    warLeague:
      leagueGroup.warLeague ||
      null,

    clans:
      normalizedClans,

    selectedClan,

    rounds,

    completedRounds,

    totalRounds:
      rounds.length,

    hasWarData,

    rosterSource:
      wantedRoster.source,

    roster:
      wantedRoster.list,

    rosterSize:
      wantedRoster.list.length,

    /*
     * Dibaca frontend untuk "Peserta CWL" dan
     * "Town Hall Breakdown".
     */

    cwlRoster:
      wantedRoster.list,

    cwlRosterSize:
      wantedRoster.list.length,

    cwlTownHallBreakdown:
      townHallBreakdown(
        wantedRoster.list
      )
  };
}


/* =========================================================
   CLASSIC WAR LOG
   Endpoint CoC: /clans/{tag}/warlog
   - Hanya perang klasik. Entri CWL (tidak punya hasil &
     tidak punya lawan) dibuang dan hanya dihitung.
   - War log bisa privat -> CoC membalas 403 accessDenied.
========================================================= */

const CLAN_TAG_PATTERN =
  /^#[0289PYLQGRJCUV]{3,15}$/;

const WARLOG_LIMIT = 50;


function validClanTag(tag) {
  return CLAN_TAG_PATTERN.test(
    cleanTag(tag)
  );
}


/* "20260930T081502.000Z" -> "2026-09-30T08:15:02.000Z" */
function cocTimeToIso(value) {
  const match =
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(?:\.(\d{1,3}))?Z$/
      .exec(String(value || ""));

  if (!match) {
    return null;
  }

  const ms =
    (match[7] || "0").padEnd(3, "0");

  return (
    `${match[1]}-${match[2]}-${match[3]}` +
    `T${match[4]}:${match[5]}:${match[6]}.${ms}Z`
  );
}


function normalizeWarLogSide(side) {
  const source =
    side || {};

  return {
    tag:
      source.tag
        ? cleanTag(source.tag)
        : null,

    name:
      source.name || null,

    badgeUrls:
      normalizeBadge(source),

    clanLevel:
      number(source.clanLevel),

    stars:
      number(source.stars),

    destructionPercentage:
      number(source.destructionPercentage),

    /* hanya ada di sisi klan yang dicari */
    attacks:
      source.attacks === undefined ||
      source.attacks === null
        ? null
        : number(source.attacks),

    expEarned:
      source.expEarned === undefined ||
      source.expEarned === null
        ? null
        : number(source.expEarned)
  };
}


function normalizeWarLogResult(result) {
  const value =
    String(result || "")
      .toLowerCase();

  if (value === "win") return "win";
  if (value === "lose") return "lose";
  if (value === "tie") return "tie";

  return null;
}


function normalizeWarLog(raw) {
  const items =
    Array.isArray(raw && raw.items)
      ? raw.items
      : [];

  const wars = [];
  const hiddenCwlEntries = [];
  let hiddenCwl = 0;

  for (const item of items) {
    const result =
      normalizeWarLogResult(item.result);

    const opponent =
      item.opponent || {};

    /* ClanWar.tag adalah WarTag CWL; Classic War tidak memilikinya. */
    const warType = String(firstValue(item.type, item.warType, item.war_type, '')).toLowerCase();
    const isCwl = Boolean(
      item.tag || item.warTag || item.war_tag ||
      item.leagueGroup || item.league_group ||
      warType === "cwl" || warType === "league"
    );

    if (isCwl) {
      hiddenCwl += 1;
      hiddenCwlEntries.push({
        endTime: cocTimeToIso(item.endTime),
        teamSize: number(item.teamSize) || null,
        resultAvailable: Boolean(result),
        warTag: item.tag || item.warTag || item.war_tag || null
      });
      continue;
    }

    /*
     * Entri tanpa hasil dan tanpa lawan yang jelas bukan
     * Classic War yang dapat ditampilkan sebagai pertandingan.
     */
    if (!result && !opponent.tag && !opponent.name) {
      hiddenCwl += 1;
      hiddenCwlEntries.push({
        endTime: cocTimeToIso(item.endTime),
        teamSize: number(item.teamSize) || null,
        resultAvailable: false
      });
      continue;
    }

    wars.push({
      result:
        result || "unknown",

      endTime:
        cocTimeToIso(item.endTime),

      teamSize:
        number(item.teamSize) || null,

      attacksPerMember:
        number(item.attacksPerMember) || null,

      clan:
        normalizeWarLogSide(item.clan),

      opponent:
        normalizeWarLogSide(opponent)
    });
  }

  wars.sort(
    (a, b) =>
      String(b.endTime || "")
        .localeCompare(
          String(a.endTime || "")
        )
  );

  return {
    wars,
    hiddenCwl,
    hiddenCwlEntries,

    hasMore:
      Boolean(
        raw &&
        raw.paging &&
        raw.paging.cursors &&
        raw.paging.cursors.after
      )
  };
}


async function getWarLog(
  tag,
  env
) {
  const raw =
    await cocFetch(
      `/clans/${encodedTag(tag)}/warlog?limit=${WARLOG_LIMIT}`,
      env
    );

  return normalizeWarLog(raw);
}


/* =========================================================
   CLASSIC WAR YANG SEDANG BERLANGSUNG
   Endpoint CoC: /clans/{tag}/currentwar
   - state: notInWar | preparation | inWar | warEnded
   - Klan yang sedang CWL membalas notInWar di sini.
   - Ikut privat kalau war log klan privat (403).
========================================================= */

function normalizeCurrentWarMember(member) {
  const source =
    member || {};

  const attacks =
    Array.isArray(source.attacks)
      ? source.attacks.map(
          attack => ({
            order:
              number(attack.order),

            stars:
              number(attack.stars),

            destructionPercentage:
              number(
                attack.destructionPercentage
              ),

            defenderTag:
              attack.defenderTag || null
          })
        )
      : [];

  const best =
    source.bestOpponentAttack;

  return {
    tag:
      source.tag || null,

    name:
      source.name || "-",

    townHallLevel:
      number(
        firstValue(
          source.townhallLevel,
          source.townHallLevel
        )
      ),

    mapPosition:
      number(source.mapPosition),

    attacks,

    opponentAttacks:
      number(source.opponentAttacks),

    bestOpponentAttack:
      best
        ? {
            stars:
              number(best.stars),

            destructionPercentage:
              number(
                best.destructionPercentage
              )
          }
        : null
  };
}


function normalizeCurrentWarSide(side) {
  const source =
    side || {};

  const members =
    (
      Array.isArray(source.members)
        ? source.members
        : []
    )
      .map(normalizeCurrentWarMember)
      .sort(
        (a, b) =>
          a.mapPosition - b.mapPosition
      );

  return {
    tag:
      source.tag
        ? cleanTag(source.tag)
        : null,

    name:
      source.name || null,

    badgeUrls:
      normalizeBadge(source),

    clanLevel:
      number(source.clanLevel),

    attacks:
      number(source.attacks),

    stars:
      number(source.stars),

    destructionPercentage:
      number(
        source.destructionPercentage
      ),

    members
  };
}


function normalizeCurrentWar(raw) {
  const state =
    String(
      (raw && raw.state) || ""
    );

  if (
    !["preparation", "inWar", "warEnded"]
      .includes(state)
  ) {
    return {
      state: "notInWar",
      war: null
    };
  }

  return {
    state,

    war: {
      state,

      teamSize:
        number(raw.teamSize),

      attacksPerMember:
        number(raw.attacksPerMember) || 2,

      preparationStartTime:
        cocTimeToIso(
          raw.preparationStartTime
        ),

      startTime:
        cocTimeToIso(raw.startTime),

      endTime:
        cocTimeToIso(raw.endTime),

      clan:
        normalizeCurrentWarSide(raw.clan),

      opponent:
        normalizeCurrentWarSide(
          raw.opponent
        )
    }
  };
}


async function getCurrentWar(
  tag,
  env
) {
  const raw =
    await cocFetch(
      `/clans/${encodedTag(tag)}/currentwar`,
      env
    );

  return normalizeCurrentWar(raw);
}


/* ========================================================= */


/* =========================================================
   CLASHKING ARCHIVE PROXY (member history + war history)

   Batasan yang harus jujur:
   - Arsip hanya berisi periode ketika ClashKing memantau klan
     ini. Tidak ada bukti arsip tersedia sejak 2012.
   - Bentuk respons dinormalisasi secara toleran. Tidak ada
     tanggal atau nilai yang dikarang: kalau field tidak ada,
     hasilnya null.
   - Setiap permintaan ke ClashKing dicatat di `diagnostics`
     (endpoint, status, jumlah item, error) supaya sumber data
     dan kegagalannya bisa dilihat langsung di respons Worker.
========================================================= */

const CK_BASE = "https://api.clashk.ing";
const CK_TIMEOUT_MS = 4500;

/* ISO, "20260930T081502.000Z", epoch detik/milidetik -> ms (atau null) */
function ckParseTime(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e11 ? value : value * 1000;
  }

  const raw = String(value).trim();

  if (/^\d{9,13}(\.\d+)?$/.test(raw)) {
    const numeric = Number(raw);
    return numeric > 1e11 ? numeric : numeric * 1000;
  }

  const coc = cocTimeToIso(raw);
  const parsed = Date.parse(
    coc || raw.replace(" ", "T")
  );

  return Number.isFinite(parsed) ? parsed : null;
}

function ckIso(value) {
  const ms = ckParseTime(value);
  return ms === null ? null : new Date(ms).toISOString();
}

/* Bentuk respons ClashKing bervariasi antar versi. */
function ckExtractItems(body) {
  if (Array.isArray(body)) {
    return body;
  }

  if (!body || typeof body !== "object") {
    return [];
  }

  for (const key of [
    "items",
    "join_leave_list",
    "joinLeaveList",
    "join_leave",
    "events",
    "wars",
    "history",
    "results",
    "data"
  ]) {
    if (Array.isArray(body[key])) {
      return body[key];
    }
  }

  /* data bersarang, misalnya { data: { items: [...] } } */
  for (const key of ["data", "result", "archive"]) {
    if (body[key] && typeof body[key] === "object") {
      const nested = ckExtractItems(body[key]);
      if (nested.length) {
        return nested;
      }
    }
  }

  return [];
}

async function ckRequest(url, extraHeaders) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    CK_TIMEOUT_MS
  );

  try {
    const response = await fetch(url.toString(), {
      method: "GET",
      headers: Object.assign({ Accept: "application/json" }, extraHeaders || {}),
      signal: controller.signal
    });

    const text = await response.text();
    let body;

    try {
      body = JSON.parse(text);
    } catch (_) {
      const error = new Error(
        "ClashKing mengembalikan respons non-JSON."
      );
      error.status = response.status || 502;
      throw error;
    }

    if (!response.ok) {
      const error = new Error(
        (body && (body.message || body.error || body.detail)) ||
        ("ClashKing HTTP " + response.status)
      );
      error.status = response.status;
      throw error;
    }

    return body;

  } catch (error) {
    if (error && error.status) {
      throw error;
    }

    const failure = new Error(
      error && error.name === "AbortError"
        ? "Permintaan ke ClashKing timeout."
        : "Tidak dapat terhubung ke ClashKing API."
    );
    failure.status = 503;
    throw failure;

  } finally {
    clearTimeout(timer);
  }
}

function ckDiagnostic(label, url, outcome) {
  return {
    endpoint: label,
    path: url.pathname,
    ok: outcome.ok,
    status: outcome.status || null,
    count: outcome.count || 0,
    added: outcome.added === undefined ? null : outcome.added,
    /* Pesan mentah upstream tidak dikirim ke klien (respons ini ikut di-cache); cukup status HTTP. */
    error: outcome.error
      ? (outcome.status ? "HTTP " + outcome.status : "Permintaan gagal")
      : null
  };
}

/* Event join/leave: satu pemain bisa punya banyak event. */
function ckNormalizeMemberEvent(item) {
  if (!item || typeof item !== "object") {
    return null;
  }

  const rawType = String(
    item.type ?? item.event ?? item.eventType ?? item.action ?? ""
  ).toLowerCase();

  const event =
    /join|enter|add/.test(rawType)
      ? "join"
      : /leave|left|exit|remove|kick/.test(rawType)
        ? "leave"
        : null;

  const rawTime =
    item.time ??
    item.timestamp ??
    item.date ??
    item.eventTime ??
    item.created_at ??
    null;

  const tag =
    item.tag ?? item.player_tag ?? item.playerTag ?? "";

  return {
    ...item,
    name:
      item.name || item.player_name || item.playerName || null,
    tag: tag ? cleanTag(tag) : "",
    type: rawType || null,
    event,
    time: ckIso(rawTime) || (rawTime ? String(rawTime) : null)
  };
}

/* Batas halaman legacy join-leave. Respons nyata dari ClashKing memotong
   tepat di batas ini (1000 catatan), sehingga catatan yang lebih baru
   tidak ikut. Karena itu Worker mencoba mengambil kelanjutannya. */
const CK_MEMBER_PAGE = 1000;
const CK_MEMBER_EXTRA_REQUESTS = 4; /* per arah (lebih baru / lebih lama), total subrequest tetap jauh di bawah batas */

async function ckMemberHistory(encoded, env) {
  const diagnostics = [];
  const events = [];
  const seen = new Set();

  const addEvents = items => {
    let added = 0;
    for (const item of items) {
      const event = ckNormalizeMemberEvent(item);
      if (!event) {
        continue;
      }

      /* Identitas event: tag (bukan nama) + jenis + waktu. */
      const identity =
        (event.tag || String(event.name || "").toLowerCase()) +
        "|" + (event.event || event.type || "") +
        "|" + (event.time || "");

      if (seen.has(identity)) {
        continue;
      }

      seen.add(identity);
      events.push(event);
      added += 1;
    }
    return added;
  };

  const legacyUrl = params => {
    const legacy = new URL(CK_BASE + "/clan/" + encoded + "/join-leave");
    Object.keys(params).forEach(key =>
      legacy.searchParams.set(key, String(params[key]))
    );
    return legacy;
  };

  const run = async (label, url, headers) => {
    try {
      const body = await ckRequest(url, headers);
      const items = ckExtractItems(body);
      const added = addEvents(items);
      diagnostics.push(
        ckDiagnostic(label, url, {
          ok: true,
          status: 200,
          count: items.length,
          added
        })
      );
      return { ok: true, count: items.length, added };
    } catch (error) {
      diagnostics.push(
        ckDiagnostic(label, url, {
          ok: false,
          status: error && error.status,
          error: error && error.message
        })
      );
      return { ok: false, error, count: 0, added: 0 };
    }
  };

  /* v2 butuh token ClashKing. Tanpa token, jangan buang request sia-sia. */
  const token = env && env.CLASHKING_TOKEN;
  const v2Url = new URL(CK_BASE + "/v2/clan/" + encoded + "/join-leave");
  let v2 = null;

  if (token) {
    v2 = await run(
      "v2 clan join-leave",
      v2Url,
      { Authorization: "Bearer " + token }
    );
  } else {
    diagnostics.push({
      endpoint: "v2 clan join-leave",
      path: v2Url.pathname,
      ok: false,
      status: null,
      count: 0,
      added: 0,
      error: "Dilewati: v2 membutuhkan token ClashKing (secret CLASHKING_TOKEN belum diatur)."
    });
  }

  const first = await run(
    "legacy clan join-leave",
    legacyUrl({ limit: CK_MEMBER_PAGE })
  );

  if (!first.ok && !(v2 && v2.ok)) {
    throw first.error;
  }

  let extended = false;
  let stillTruncated = first.ok && first.count >= CK_MEMBER_PAGE;

  /* Halaman penuh = kemungkinan masih ada catatan di luar jendela.
     Cari ke arah lebih baru lalu lebih lama memakai batas waktu (detik).
     Jika parameter diabaikan, tidak ada event baru dan perulangan berhenti. */
  if (stillTruncated) {
    for (const direction of ["newer", "older"]) {
      let requests = 0;

      while (requests < CK_MEMBER_EXTRA_REQUESTS) {
        const times = events
          .map(event => ckParseTime(event.time))
          .filter(ms => ms !== null);

        if (!times.length) {
          break;
        }

        const edge =
          direction === "newer"
            ? Math.floor(Math.max(...times) / 1000)
            : Math.ceil(Math.min(...times) / 1000);

        const params =
          direction === "newer"
            ? { limit: CK_MEMBER_PAGE, timestamp_start: edge }
            : { limit: CK_MEMBER_PAGE, timestamp_end: edge };

        requests += 1;
        const page = await run(
          "legacy clan join-leave (" +
            (direction === "newer" ? "lebih baru" : "lebih lama") + ")",
          legacyUrl(params)
        );

        if (!page.ok || !page.added) {
          /* Tidak ada tambahan: arah ini sudah habis (atau parameter
             tidak didukung). */
          if (page.ok && page.count < CK_MEMBER_PAGE) {
            /* Halaman tidak penuh dan tidak menambah apa pun: ujung data. */
          }
          break;
        }

        extended = true;

        if (page.count < CK_MEMBER_PAGE) {
          /* Halaman terakhir arah ini tidak penuh: sudah mencapai ujung. */
          break;
        }
      }
    }

    /* Dianggap lengkap hanya jika ada perluasan berhasil dan halaman
       terakhir tidak penuh. Selain itu tetap diberi tanda terpotong. */
    const last = diagnostics[diagnostics.length - 1];
    stillTruncated = !(extended && last && last.ok && last.count < CK_MEMBER_PAGE);
  }

  events.sort(
    (a, b) =>
      (ckParseTime(b.time) || 0) - (ckParseTime(a.time) || 0)
  );

  const stamps = events
    .map(event => ckParseTime(event.time))
    .filter(ms => ms !== null);

  return {
    items: events,
    available: events.length,
    earliest: stamps.length ? new Date(Math.min(...stamps)).toISOString() : null,
    latest: stamps.length ? new Date(Math.max(...stamps)).toISOString() : null,
    truncated: stillTruncated,
    source: "ClashKing join-leave (" + (v2 && v2.ok ? "v2 + " : "") + "legacy, digabung dan dideduplikasi)",
    diagnostics
  };
}

/* Identitas war yang stabil: tag lawan + waktu selesai (detik). */
function ckWarIdentity(item) {
  const clan = (item && (item.clan || item.target)) || {};
  const opponent = (item && (item.opponent || item.enemy)) || {};

  const endMs = ckParseTime(
    item && (
      item.endTime ??
      item.end_time ??
      item.time ??
      item.date ??
      item.startTime
    )
  );

  const opponentKey = String(
    opponent.tag || opponent.clanTag || opponent.name || ""
  ).toUpperCase();

  return (
    opponentKey +
    "|" +
    (endMs === null ? "?" : Math.floor(endMs / 1000)) +
    "|" +
    String(clan.tag || clan.name || "").toUpperCase()
  );
}

function ckWarEndMs(item) {
  return ckParseTime(
    item && (
      item.endTime ??
      item.end_time ??
      item.time ??
      item.date ??
      item.startTime
    )
  );
}

async function ckWarHistory(encoded, env) {
  const all = [];
  const seen = new Set();
  const diagnostics = [];
  const maxPages = 5;
  const pageSize = 250;
  let before = null;
  let pages = 0;
  let partial = false;

  const legacyUrl = () => {
    const legacy = new URL(
      CK_BASE + "/war/" + encoded + "/previous"
    );
    legacy.searchParams.set("limit", "1000");
    return legacy;
  };

  const addBatch = batch => {
    let added = 0;
    for (const item of batch) {
      const identity = ckWarIdentity(item);
      if (seen.has(identity)) {
        continue;
      }
      seen.add(identity);
      all.push(item);
      added += 1;
    }
    return added;
  };

  for (let page = 0; page < maxPages; page++) {
    const url = new URL(
      CK_BASE + "/v2/clan/" + encoded + "/wars"
    );
    url.searchParams.set("limit", String(pageSize));
    if (before) {
      url.searchParams.set("time[before]", before);
    }

    let batch = [];
    const token = env && env.CLASHKING_TOKEN;

    if (token) {
      try {
        const body = await ckRequest(url, {
          Authorization: "Bearer " + token
        });
        batch = ckExtractItems(body);
        diagnostics.push(
          ckDiagnostic("v2 clan wars (halaman " + (page + 1) + ")", url, {
            ok: true,
            status: 200,
            count: batch.length
          })
        );
      } catch (error) {
        diagnostics.push(
          ckDiagnostic("v2 clan wars (halaman " + (page + 1) + ")", url, {
            ok: false,
            status: error && error.status,
            error: error && error.message
          })
        );

        if (page > 0) {
          /* Halaman lama sudah terkumpul; jangan buang hasilnya. */
          partial = true;
          break;
        }
      }
    } else {
      diagnostics.push({
        endpoint: "v2 clan wars (halaman " + (page + 1) + ")",
        path: url.pathname,
        ok: false,
        status: null,
        count: 0,
        added: null,
        error: "Dilewati: v2 membutuhkan token ClashKing (secret CLASHKING_TOKEN belum diatur)."
      });
    }

    pages += 1;

    /* Halaman pertama kosong/gagal: coba rute legacy publik. */
    if (page === 0 && !batch.length) {
      const url2 = legacyUrl();
      try {
        const body = await ckRequest(url2);
        batch = ckExtractItems(body);
        diagnostics.push(
          ckDiagnostic("legacy previous wars", url2, {
            ok: true,
            status: 200,
            count: batch.length
          })
        );
      } catch (error) {
        diagnostics.push(
          ckDiagnostic("legacy previous wars", url2, {
            ok: false,
            status: error && error.status,
            error: error && error.message
          })
        );
        if (!all.length && !diagnostics.some(d => d.ok)) {
          throw error;
        }
      }
    }

    if (!batch.length) {
      break;
    }

    const added = addBatch(batch);

    /* Tidak ada item baru: parameter waktu tidak maju atau halaman
       identik. Berhenti agar halaman yang sama tidak diminta ulang. */
    if (!added) {
      break;
    }

    let oldest = null;
    for (const item of batch) {
      const ms = ckWarEndMs(item);
      if (ms !== null && (oldest === null || ms < oldest)) {
        oldest = ms;
      }
    }

    if (batch.length < pageSize || oldest === null) {
      break;
    }

    const nextBefore = new Date(oldest - 1).toISOString();
    if (nextBefore === before) {
      break;
    }
    before = nextBefore;
  }

  all.sort(
    (a, b) => (ckWarEndMs(b) || 0) - (ckWarEndMs(a) || 0)
  );

  return {
    items: all,
    fetched: all.length,
    pages,
    partial,
    source: "ClashKing stored clan wars (v2, fallback legacy)",
    diagnostics
  };
}

async function getClashKingHistory(tag, kind, env) {
  const encoded = encodeURIComponent(cleanTag(tag));

  return kind === "warhistory"
    ? ckWarHistory(encoded, env)
    : ckMemberHistory(encoded, env);
}

/* =========================================================
   ROUTER
========================================================= */

export default {
  async fetch(
    request,
    env
  ) {
    try {
      /*
       * CORS preflight
       */

      if (
        request.method ===
        "OPTIONS"
      ) {
        return new Response(
          null,
          {
            status: 204,
            headers:
              corsHeaders(
                request
              )
          }
        );
      }


      /*
       * Hanya GET
       */

      if (
        request.method !==
        "GET"
      ) {
        return errorResponse(
          request,
          "Method tidak didukung.",
          405
        );
      }


      const url =
        new URL(
          request.url
        );

      const pathname =
        url.pathname;

      const apiRoutes = new Set([
        "/player",
        "/clan",
        "/cwl",
        "/warlog",
        "/currentwar",
        "/memberhistory",
        "/warhistory"
      ]);

      if (apiRoutes.has(pathname)) {
        try {
          if (await isRateLimited(request, env)) {
            return errorResponse(
              request,
              "Terlalu banyak permintaan. Tunggu sebentar sebelum mencoba lagi.",
              429,
              "rateLimited",
              { "Retry-After": "60" }
            );
          }
        } catch {
          return errorResponse(
            request,
            "Pemeriksaan batas permintaan sedang tidak tersedia. Coba lagi sebentar.",
            503,
            "rateLimiterUnavailable",
            { "Retry-After": "30" }
          );
        }
      }


      /* ===================================================
         ROOT
      =================================================== */

      if (
        pathname === "/" ||
        pathname === ""
      ) {
        return json(
          {
            ok: true,

            service:
              "Sarjana Checker API",

            version:
              "2026.10"
          },
          request
        );
      }


      /* ===================================================
         PLAYER
      =================================================== */

      if (
        pathname === "/player"
      ) {
        const tag =
          url.searchParams.get(
            "tag"
          );

        if (!tag) {
          return errorResponse(
            request,
            "Parameter tag wajib diisi.",
            400,
            "missingTag"
          );
        }

        const normalizedTag = cleanTag(tag);

        if (!validClanTag(normalizedTag)) {
          return errorResponse(
            request,
            "Format player tag tidak valid. Contoh: #2J0P2GR08",
            400,
            "invalidTag"
          );
        }

        return cachedJson(
          request,
          `/__cache/player/${encodeURIComponent(normalizedTag)}`,
          30,
          async () => {
            try {
              const player =
                await getPlayer(
                  normalizedTag,
                  env
                );

              return json(
                {
                  ok: true,
                  player
                },
                request
              );
            } catch (error) {
              return apiErrorResponse(
                request,
                error,
                "Player"
              );
            }
          }
        );
      }


      /* ===================================================
         CLAN
      =================================================== */

      if (
        pathname === "/clan"
      ) {
        const tag =
          url.searchParams.get(
            "tag"
          );

        if (!tag) {
          return errorResponse(
            request,
            "Parameter tag wajib diisi.",
            400,
            "missingTag"
          );
        }

        const normalizedTag = cleanTag(tag);

        if (!validClanTag(normalizedTag)) {
          return errorResponse(
            request,
            "Format clan tag tidak valid. Contoh: #2J0P2GR08",
            400,
            "invalidTag"
          );
        }

        return cachedJson(
          request,
          `/__cache/clan/${encodeURIComponent(normalizedTag)}`,
          60,
          async () => {
            try {
              const clan =
                await getClan(
                  normalizedTag,
                  env
                );

              return json(
                {
                  ok: true,
                  clan: normalizeClan(clan)
                },
                request
              );
            } catch (error) {
              return apiErrorResponse(
                request,
                error,
                "Clan"
              );
            }
          }
        );
      }


      /* ===================================================
         CWL
      =================================================== */

      if (
        pathname === "/cwl"
      ) {
        const tag =
          url.searchParams.get(
            "tag"
          );

        if (!tag) {
          return errorResponse(
            request,
            "Parameter tag wajib diisi.",
            400,
            "missingTag"
          );
        }

        const normalizedTag = cleanTag(tag);

        if (!validClanTag(normalizedTag)) {
          return errorResponse(
            request,
            "Format clan tag tidak valid. Contoh: #2J0P2GR08",
            400,
            "invalidTag"
          );
        }

        try {
          const cwl =
            await getCWL(
              normalizedTag,
              env
            );

          return json(
            cwl,
            request
          );
        } catch (error) {
          return apiErrorResponse(
            request,
            error,
            "CWL"
          );
        }
      }


      /* ===================================================
         CLASSIC WAR LOG
      =================================================== */

      if (
        pathname === "/warlog"
      ) {
        const rawTag =
          url.searchParams.get(
            "tag"
          );

        if (!rawTag) {
          return errorResponse(
            request,
            "Parameter tag wajib diisi.",
            400,
            "missingTag"
          );
        }

        const tag =
          cleanTag(rawTag);

        if (!validClanTag(tag)) {
          return errorResponse(
            request,
            "Format clan tag tidak valid. Contoh: #2J0P2GR08",
            400
          );
        }

        try {
          const log =
            await getWarLog(
              tag,
              env
            );

          return json(
            {
              ok: true,
              tag,
              ...log
            },
            request
          );
        } catch (error) {
          const status =
            error && error.status;

          if (status === 403) {
            return json(
              {
                ok: false,
                code: "private",
                error:
                  "War log klan ini privat, jadi datanya tidak bisa diakses. Leader/co-leader perlu mengubah War Log menjadi Publik di pengaturan klan."
              },
              request,
              403
            );
          }

          if (status === 404) {
            return json(
              {
                ok: false,
                code: "notFound",
                error:
                  "Clan tidak ditemukan. Cek lagi clan tag-nya."
              },
              request,
              404
            );
          }

          return apiErrorResponse(
            request,
            error,
            "War log"
          );
        }
      }


      /* ===================================================
         CLASSIC WAR BERLANGSUNG
      =================================================== */

      if (
        pathname === "/currentwar"
      ) {
        const rawTag =
          url.searchParams.get(
            "tag"
          );

        if (!rawTag) {
          return errorResponse(
            request,
            "Parameter tag wajib diisi.",
            400,
            "missingTag"
          );
        }

        const tag =
          cleanTag(rawTag);

        if (!validClanTag(tag)) {
          return errorResponse(
            request,
            "Format clan tag tidak valid. Contoh: #2J0P2GR08",
            400
          );
        }

        try {
          const current =
            await getCurrentWar(
              tag,
              env
            );

          return json(
            {
              ok: true,
              tag,
              ...current
            },
            request
          );
        } catch (error) {
          const status =
            error && error.status;

          if (status === 403) {
            return json(
              {
                ok: false,
                code: "private",
                error:
                  "War log klan ini privat, jadi perang yang sedang berlangsung tidak bisa dilihat. Leader/co-leader perlu mengubah War Log menjadi Publik di pengaturan klan."
              },
              request,
              403
            );
          }

          if (status === 404) {
            return json(
              {
                ok: false,
                code: "notFound",
                error:
                  "Clan tidak ditemukan. Cek lagi clan tag-nya."
              },
              request,
              404
            );
          }

          return apiErrorResponse(
            request,
            error,
            "Current war"
          );
        }
      }


      /* CLAN HISTORY: archived data provided by ClashKing */
      if (pathname === "/memberhistory" || pathname === "/warhistory") {
        const rawTag = url.searchParams.get("tag");
        if (!rawTag) return errorResponse(request, "Parameter tag wajib diisi.", 400, "missingTag");
        const tag = cleanTag(rawTag);
        if (!validClanTag(tag)) return errorResponse(request, "Format clan tag tidak valid.", 400, "invalidTag");
        const kind = pathname === "/memberhistory" ? "memberhistory" : "warhistory";
        return cachedJson(request, "/__cache/" + kind + "/" + encodeURIComponent(tag), 300, async () => {
          try {
            const archive = await getClashKingHistory(tag, kind, env);
            return json({ ok: true, tag, source: "ClashKing", archive }, request);
          } catch (error) {
            const status = Number(error && error.status) || 502;
            /* Pesan mentah upstream hanya masuk log Worker, tidak ke klien (dan tidak ke cache). */
            console.error("ClashKing " + kind + " gagal", status, error && error.message ? String(error.message).slice(0, 300) : "");
            return errorResponse(
              request,
              "ClashKing gagal mengambil " +
                (kind === "memberhistory" ? "member history" : "war history") +
                ". HTTP " + status + ".",
              status >= 400 && status <= 599 ? status : 502,
              status === 401 || status === 403 ? "clashKingAccessError" : "clashKingHistoryError"
            );
          }
        });
      }

      /* ===================================================
         ACCOUNT AGE ESTIMATE
      =================================================== */

      if (pathname === "/account-age") {
        const tag = String(url.searchParams.get("tag") || "").replace(/[^A-Z0-9]/gi, "");
        if (!tag || !/^[0289PYLQGRJCUV]+$/i.test(tag)) {
          return errorResponse(request, "Player tag tidak valid.", 400, "invalidTag");
        }
        try {
          const upstream = await fetch("https://clashma.com/tracker/age?tag=" + encodeURIComponent(tag), {
            headers: { "Accept": "text/html,application/xhtml+xml" },
            cf: { cacheTtl: 3600, cacheEverything: true }
          });
          if (!upstream.ok) {
            return errorResponse(request, "Sumber estimasi usia akun tidak tersedia (HTTP " + upstream.status + ").", 502, "ageSourceUnavailable");
          }
          const page = await upstream.text();
          const textContent = page
            .replace(/<script[\s\S]*?<\/script>/gi, " ")
            .replace(/<style[\s\S]*?<\/style>/gi, " ")
            .replace(/<[^>]+>/g, " ")
            .replace(/&nbsp;|&#160;/gi, " ")
            .replace(/&amp;/gi, "&")
            .replace(/\s+/g, " ");
          const match = textContent.match(/(?:account|created|creation|joined|made|registered|dibuat|pembuatan)[^0-9]{0,80}((?:19|20)\d{2})/i)
            || textContent.match(/((?:19|20)\d{2})[^.]{0,60}(?:account|created|creation|joined|made|registered|dibuat|pembuatan)/i)
            || page.match(/(?:createdYear|created_year|creationYear|accountYear|year)[^0-9]{0,20}((?:19|20)\d{2})/i);
          if (!match) return errorResponse(request, "Tahun estimasi tidak ditemukan pada data sumber.", 502, "ageEstimateNotFound");
          return json({ ok: true, tag, year: match[1], estimate: "Perkiraan dibuat: " + match[1], source: "Clashma" }, request, 200, { "Cache-Control": "public, max-age=3600" });
        } catch (error) {
          console.error("Account age lookup failed", error && error.message ? String(error.message).slice(0, 200) : "");
          return errorResponse(request, "Gagal mengambil estimasi usia akun. Coba lagi nanti.", 502, "ageLookupFailed");
        }
      }

      /* ===================================================
         UNKNOWN ROUTE
      =================================================== */

      return errorResponse(
        request,
        "Endpoint tidak ditemukan.",
        404
      );

    } catch (error) {
      console.error("Unhandled worker error", error instanceof Error ? error.message : String(error));
      return errorResponse(
        request,
        "Terjadi kesalahan pada server.",
        500,
        "internalError"
      );
    }
  }
};
