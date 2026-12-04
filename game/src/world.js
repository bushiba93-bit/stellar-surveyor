// The game's rules and state, with no drawing and no browser in it: the ship,
// the orbiting planets, the station, the asteroid belt, scanning, mining,
// cargo, credits, upgrades, the win and the two ways to lose. step() advances
// one fixed step and returns what happened as bit flags, so the caller can
// react (sound, announcements) without the world knowing about screens.
import {
  ASTEROID_DAMAGE, BASE_CARGO, BASE_FUEL, BASE_MAX_SPEED, BASE_SCAN_RANGE,
  BASE_SHIELD, BASE_THRUST, DOCK_MAX_SPEED, DOCK_RANGE, MINERALS, MINE_RANGE,
  MINE_SECONDS, MINE_SLOW, PLANETS, RARE_IDS, SCAN_FUEL_COST, SCAN_SECONDS,
  SHIELD_REGEN_DELAY, SHIELD_REGEN_PER_S, SHIP_RADIUS, STATION_ORBIT,
  STATION_RADIUS, SUN_RADIUS, THRUST_FUEL_PER_S, UPGRADES, WORLD_CX, WORLD_CY,
  WORLD_H, WORLD_W, upgradeCost,
} from './config.js';

export const EVENT_PICKUP = 1;
export const EVENT_SCAN = 2;
export const EVENT_HIT = 4;
export const EVENT_DOCK = 8;
export const EVENT_SELL = 16;
export const EVENT_UPGRADE = 32;
export const EVENT_WIN = 64;
export const EVENT_OVER = 128;
export const EVENT_DEPLETED = 256;
export const EVENT_REFUEL = 512;
export const EVENT_LAUNCH = 1024;

function dist(ax, ay, bx, by) {
  return Math.hypot(ax - bx, ay - by);
}

/** Steering helper shared by the click-to-fly autopilot and the shot scenes. */
export function steerToward(state, tx, ty, maxSpeed) {
  const dx = tx - state.ship.x;
  const dy = ty - state.ship.y;
  const d = Math.hypot(dx, dy);
  if (d < 12) return { tx: 0, ty: 0, arrive: true };
  const slow = Math.min(1, d / 220);
  const want = maxSpeed * slow;
  const wvx = (dx / d) * want;
  const wvy = (dy / d) * want;
  let ax = wvx - state.ship.vx;
  let ay = wvy - state.ship.vy;
  // Nudge around nearby rocks instead of ploughing through them.
  for (const rock of state.asteroids) {
    const rx = state.ship.x - rock.x;
    const ry = state.ship.y - rock.y;
    const rd = Math.hypot(rx, ry);
    const near = rock.radius + 130;
    if (rd < near && rd > 1) {
      const push = ((near - rd) / near) * 320;
      ax += (rx / rd) * push;
      ay += (ry / rd) * push;
    }
  }
  const mag = Math.hypot(ax, ay);
  if (mag < 24) return { tx: 0, ty: 0, arrive: false };
  const clamp = Math.min(1, mag / 240);
  return { tx: (ax / mag) * clamp, ty: (ay / mag) * clamp, arrive: false };
}

export function createWorld(random) {
  const state = {
    ship: { x: 0, y: 0, vx: 0, vy: 0, angle: -Math.PI / 2, thrusting: false },
    planets: [],
    asteroids: [],
    stars: [],
    nebulas: [],
    stationAngle: 0,
    fuel: BASE_FUEL,
    shield: BASE_SHIELD,
    credits: 40,
    cargo: [], // mineral ids, one entry per unit
    secured: [], // rare ids delivered to the station
    upgrades: { engine: 0, cargo: 0, shield: 0, scanner: 0, tank: 0 },
    log: [],
    elapsed: 0,
    docked: false,
    scanning: null, // { planet, t }
    mining: null, // { planet, t }
    scanCooldown: 0,
    invulnerable: 0,
    sinceHit: 99,
    strandedTimer: 0,
    won: false,
    over: false,
    overReason: '',
    particles: [],
    popups: [],
    seed: 0,
  };

  function stationPos() {
    return {
      x: WORLD_CX + Math.cos(state.stationAngle) * STATION_ORBIT,
      y: WORLD_CY + Math.sin(state.stationAngle) * STATION_ORBIT,
    };
  }

  function planetPos(p) {
    return {
      x: WORLD_CX + Math.cos(p.angle) * p.orbitR,
      y: WORLD_CY + Math.sin(p.angle) * p.orbitR,
    };
  }

  function log(text) {
    state.log.push({ t: state.elapsed, text });
    if (state.log.length > 40) state.log.shift();
  }

  function maxFuel() { return BASE_FUEL + state.upgrades.tank * 60; }
  function maxShield() { return BASE_SHIELD + state.upgrades.shield * 50; }
  function maxCargo() { return BASE_CARGO + state.upgrades.cargo * 6; }
  function maxSpeed() { return BASE_MAX_SPEED * (1 + 0.12 * state.upgrades.engine); }
  function thrust() { return BASE_THRUST * (1 + 0.25 * state.upgrades.engine); }
  function scanRange() { return BASE_SCAN_RANGE + state.upgrades.scanner * 140; }

  function burst(x, y, color, n, speed) {
    for (let i = 0; i < n; i += 1) {
      const a = random.next() * Math.PI * 2;
      const s = random.range(speed * 0.3, speed);
      state.particles.push({
        x, y, vx: Math.cos(a) * s, vy: Math.sin(a) * s,
        life: random.range(0.4, 0.9), maxLife: 0.9, size: random.range(1.5, 3.5), color,
      });
    }
  }

  function popup(x, y, text, color) {
    state.popups.push({ x, y, text, color, life: 1.6 });
  }

  function reset() {
    state.ship.x = WORLD_CX + STATION_ORBIT + 120;
    state.ship.y = WORLD_CY;
    state.ship.vx = 0;
    state.ship.vy = 0;
    state.ship.angle = 0;
    state.ship.thrusting = false;
    state.planets = PLANETS.map((def, i) => ({
      ...def,
      angle: def.angle,
      rareLeft: def.mineral ? 3 : 0,
      oreLeft: 6,
      scanned: false,
      speckles: Array.from({ length: 14 }, () => ({
        a: random.next() * Math.PI * 2,
        r: random.next() * 0.75,
        s: random.range(1.5, 4),
      })),
      index: i,
    }));
    state.asteroids = [];
    for (let i = 0; i < 26; i += 1) {
      const belt = i < 18;
      const orbitR = belt ? random.range(900, 1520) : random.range(300, 1700);
      const angle = random.next() * Math.PI * 2;
      const verts = Array.from({ length: 8 }, (_, k) => {
        const a = (k / 8) * Math.PI * 2;
        return { a, r: random.range(0.7, 1.15) };
      });
      state.asteroids.push({
        orbitR, angle, speed: random.range(0.002, 0.006) * (random.next() < 0.5 ? 1 : -1),
        radius: random.range(11, 26), rot: random.next() * Math.PI * 2,
        rotSpeed: random.range(-0.3, 0.3), verts,
        x: 0, y: 0,
      });
    }
    state.stars = [];
    for (let layer = 0; layer < 3; layer += 1) {
      const arr = [];
      for (let i = 0; i < 130 - layer * 30; i += 1) {
        arr.push({
          x: random.next() * WORLD_W, y: random.next() * WORLD_H,
          r: random.range(0.6, 1.8 - layer * 0.3),
          tw: random.next() * Math.PI * 2,
        });
      }
      state.stars.push(arr);
    }
    state.nebulas = [];
    for (let i = 0; i < 7; i += 1) {
      state.nebulas.push({
        x: random.next() * WORLD_W, y: random.next() * WORLD_H,
        r: random.range(260, 520),
        color: random.pick(['#274b8f', '#5b2d7a', '#1d5c4a', '#7a2d4b', '#2d4a7a']),
      });
    }
    state.stationAngle = 0;
    state.fuel = maxFuel();
    state.shield = maxShield();
    state.credits = 40;
    state.cargo = [];
    state.secured = [];
    state.upgrades = { engine: 0, cargo: 0, shield: 0, scanner: 0, tank: 0 };
    state.log = [];
    state.elapsed = 0;
    state.docked = false;
    state.scanning = null;
    state.mining = null;
    state.scanCooldown = 0;
    state.invulnerable = 0;
    state.sinceHit = 99;
    state.strandedTimer = 0;
    state.won = false;
    state.over = false;
    state.overReason = '';
    state.particles = [];
    state.popups = [];
    log('Launched from Haven Station. Survey the Kestrel system.');
    log('Mission: find all 5 rare minerals and bring them home.');
  }

  function nearestPlanet(x, y, maxD) {
    let best = null;
    let bestD = maxD;
    for (const p of state.planets) {
      const pos = planetPos(p);
      const d = dist(x, y, pos.x, pos.y) - p.radius;
      if (d < bestD) { bestD = d; best = { planet: p, pos, d }; }
    }
    return best;
  }

  function cargoCount(id) {
    return state.cargo.filter((c) => c === id).length;
  }

  function step(dt, ctrl) {
    if (state.over || state.won) return 0;
    let events = 0;
    state.elapsed += dt;
    state.scanCooldown = Math.max(0, state.scanCooldown - dt);
    state.invulnerable = Math.max(0, state.invulnerable - dt);
    state.sinceHit += dt;
    const ship = state.ship;

    // The system keeps turning: planets, station and rocks on their orbits.
    for (const p of state.planets) p.angle += p.orbitSpeed * dt;
    state.stationAngle += 0.02 * dt;
    for (const rock of state.asteroids) {
      rock.angle += rock.speed * dt;
      rock.rot += rock.rotSpeed * dt;
      rock.x = WORLD_CX + Math.cos(rock.angle) * rock.orbitR;
      rock.y = WORLD_CY + Math.sin(rock.angle) * rock.orbitR;
    }
    const station = stationPos();

    // Particles and popups age whether docked or flying.
    for (const pt of state.particles) {
      pt.life -= dt;
      pt.x += pt.vx * dt;
      pt.y += pt.vy * dt;
    }
    state.particles = state.particles.filter((pt) => pt.life > 0);
    for (const pp of state.popups) { pp.life -= dt; pp.y -= 22 * dt; }
    state.popups = state.popups.filter((pp) => pp.life > 0);

    if (state.docked) {
      ship.vx = 0;
      ship.vy = 0;
      ship.x = station.x + STATION_RADIUS + 26;
      ship.y = station.y;
      ship.angle = 0;
      if (ctrl.launch) {
        state.docked = false;
        ship.vx = 60;
        events |= EVENT_LAUNCH;
        log('Undocked. Fly safe, Surveyor.');
      }
      if (ctrl.refuel) {
        const missing = maxFuel() - state.fuel;
        const cost = Math.ceil(missing / 4);
        if (missing > 0.5 && state.credits >= cost) {
          state.credits -= cost;
          state.fuel = maxFuel();
          events |= EVENT_REFUEL;
          log(`Refuelled to ${Math.round(state.fuel)} fuel for ${cost} cr.`);
        }
      }
      if (ctrl.repair) {
        const missing = maxShield() - state.shield;
        const cost = Math.ceil(missing / 3);
        if (missing > 0.5 && state.credits >= cost) {
          state.credits -= cost;
          state.shield = maxShield();
          events |= EVENT_REFUEL;
          log(`Shield repaired to ${Math.round(state.shield)} for ${cost} cr.`);
        }
      }
      if (ctrl.sell) {
        const ferrite = cargoCount('ferrite');
        if (ferrite > 0) {
          const gain = ferrite * MINERALS.ferrite.price;
          state.cargo = state.cargo.filter((c) => c !== 'ferrite');
          state.credits += gain;
          events |= EVENT_SELL;
          log(`Sold ${ferrite} Ferrite for ${gain} cr.`);
        }
      }
      if (ctrl.upgrade) {
        const def = UPGRADES.find((u) => u.id === ctrl.upgrade);
        const level = state.upgrades[ctrl.upgrade];
        const cost = def ? upgradeCost(ctrl.upgrade, level) : null;
        if (def && cost !== null && state.credits >= cost) {
          state.credits -= cost;
          state.upgrades[ctrl.upgrade] = level + 1;
          if (ctrl.upgrade === 'tank') state.fuel = maxFuel();
          if (ctrl.upgrade === 'shield') state.shield = maxShield();
          events |= EVENT_UPGRADE;
          log(`Installed ${def.name} Mk ${level + 1} for ${cost} cr.`);
        }
      }
      return events;
    }

    // --- Flight ---
    const mag = Math.hypot(ctrl.tx || 0, ctrl.ty || 0);
    ship.thrusting = mag > 0.05 && state.fuel > 0;
    if (ship.thrusting) {
      const nx = (ctrl.tx || 0) / (mag || 1);
      const ny = (ctrl.ty || 0) / (mag || 1);
      const power = Math.min(1, mag);
      ship.vx += nx * thrust() * power * dt;
      ship.vy += ny * thrust() * power * dt;
      ship.angle = Math.atan2(ny, nx);
      state.fuel = Math.max(0, state.fuel - THRUST_FUEL_PER_S * power * dt);
      // Engine exhaust.
      const bx = ship.x - Math.cos(ship.angle) * 16;
      const by = ship.y - Math.sin(ship.angle) * 16;
      state.particles.push({
        x: bx, y: by,
        vx: -Math.cos(ship.angle) * 120 + (random.next() - 0.5) * 40,
        vy: -Math.sin(ship.angle) * 120 + (random.next() - 0.5) * 40,
        life: 0.35, maxLife: 0.35, size: random.range(2, 4),
        color: random.pick(['#ffb347', '#ff7a3c', '#ffe08a']),
      });
    }
    const damp = Math.exp(-0.06 * dt);
    ship.vx *= damp;
    ship.vy *= damp;
    const speed = Math.hypot(ship.vx, ship.vy);
    const cap = maxSpeed();
    if (speed > cap) {
      ship.vx = (ship.vx / speed) * cap;
      ship.vy = (ship.vy / speed) * cap;
    }
    ship.x += ship.vx * dt;
    ship.y += ship.vy * dt;
    if (ship.x < 40) { ship.x = 40; ship.vx = Math.abs(ship.vx) * 0.5; }
    if (ship.x > WORLD_W - 40) { ship.x = WORLD_W - 40; ship.vx = -Math.abs(ship.vx) * 0.5; }
    if (ship.y < 40) { ship.y = 40; ship.vy = Math.abs(ship.vy) * 0.5; }
    if (ship.y > WORLD_H - 40) { ship.y = WORLD_H - 40; ship.vy = -Math.abs(ship.vy) * 0.5; }

    // Shield slowly recovers once the dust settles.
    if (state.sinceHit > SHIELD_REGEN_DELAY && state.shield < maxShield()) {
      state.shield = Math.min(maxShield(), state.shield + SHIELD_REGEN_PER_S * dt);
    }

    // Asteroid impacts.
    for (const rock of state.asteroids) {
      const d = dist(ship.x, ship.y, rock.x, rock.y);
      if (d < rock.radius + SHIP_RADIUS && state.invulnerable <= 0) {
        state.shield -= ASTEROID_DAMAGE;
        state.sinceHit = 0;
        state.invulnerable = 1;
        const nx = (ship.x - rock.x) / (d || 1);
        const ny = (ship.y - rock.y) / (d || 1);
        ship.vx += nx * 150;
        ship.vy += ny * 150;
        burst(ship.x, ship.y, '#ffb347', 14, 160);
        events |= EVENT_HIT;
        log(`Hull impact! Shield ${Math.max(0, Math.round(state.shield))}.`);
        if (state.shield <= 0) {
          state.shield = 0;
          state.over = true;
          state.overReason = 'destroyed';
          burst(ship.x, ship.y, '#ff6b4a', 40, 260);
          burst(ship.x, ship.y, '#ffd94d', 24, 200);
          log('The Pathfinder broke apart among the rocks.');
          return events | EVENT_OVER;
        }
      }
    }

    // Planets are solid: bounce off gently.
    for (const p of state.planets) {
      const pos = planetPos(p);
      const d = dist(ship.x, ship.y, pos.x, pos.y);
      if (d < p.radius + SHIP_RADIUS) {
        const nx = (ship.x - pos.x) / (d || 1);
        const ny = (ship.y - pos.y) / (d || 1);
        ship.x = pos.x + nx * (p.radius + SHIP_RADIUS);
        ship.y = pos.y + ny * (p.radius + SHIP_RADIUS);
        const into = ship.vx * nx + ship.vy * ny;
        if (into < 0) {
          ship.vx -= nx * into * 1.6;
          ship.vy -= ny * into * 1.6;
        }
      }
    }

    // --- Scanning ---
    if (state.scanning) {
      const sc = state.scanning;
      const pos = planetPos(sc.planet);
      const d = dist(ship.x, ship.y, pos.x, pos.y) - sc.planet.radius;
      if (d > scanRange()) {
        state.scanning = null;
        log(`Scan of ${sc.planet.name} lost — out of range.`);
      } else {
        sc.t += dt;
        if (sc.t >= SCAN_SECONDS) {
          const p = sc.planet;
          p.scanned = true;
          state.scanning = null;
          state.fuel = Math.max(0, state.fuel - SCAN_FUEL_COST);
          state.scanCooldown = 0.5;
          events |= EVENT_SCAN;
          if (p.mineral) {
            log(`Scanned ${p.name}: ${MINERALS[p.mineral].name} detected (${p.rareLeft} units).`);
          } else {
            log(`Scanned ${p.name}: Ferrite deposits (${p.oreLeft} units). No rare mineral.`);
          }
          popup(pos.x, pos.y - p.radius - 14, 'SCANNED', '#8fe3ff');
        }
      }
    } else if (ctrl.scan && state.scanCooldown <= 0) {
      const near = nearestPlanet(ship.x, ship.y, scanRange());
      if (near && !near.planet.scanned) {
        state.scanning = { planet: near.planet, t: 0 };
        log(`Scanning ${near.planet.name}…`);
      }
    }

    // --- Mining ---
    const near = nearestPlanet(ship.x, ship.y, MINE_RANGE);
    const curSpeed = Math.hypot(ship.vx, ship.vy);
    if (near && curSpeed < MINE_SLOW && state.cargo.length < maxCargo()
      && (near.planet.rareLeft > 0 || near.planet.oreLeft > 0)) {
      if (!state.mining || state.mining.planet !== near.planet) {
        state.mining = { planet: near.planet, t: 0 };
      }
      state.mining.t += dt;
      const pos = planetPos(near.planet);
      const mx = ship.x + (pos.x - ship.x) * 0.5;
      const my = ship.y + (pos.y - ship.y) * 0.5;
      if (random.next() < 0.5) {
        state.particles.push({
          x: mx + (random.next() - 0.5) * 30, y: my + (random.next() - 0.5) * 30,
          vx: (ship.x - mx) * 0.4, vy: (ship.y - my) * 0.4,
          life: 0.4, maxLife: 0.4, size: random.range(1.5, 3),
          color: near.planet.mineral ? MINERALS[near.planet.mineral].color : '#cfd6dd',
        });
      }
      if (state.mining.t >= MINE_SECONDS) {
        state.mining.t = 0;
        const p = near.planet;
        let id;
        if (p.rareLeft > 0) { p.rareLeft -= 1; id = p.mineral; }
        else { p.oreLeft -= 1; id = 'ferrite'; }
        state.cargo.push(id);
        events |= EVENT_PICKUP;
        log(`Collected 1 × ${MINERALS[id].name} from ${p.name}.`);
        popup(ship.x, ship.y - 24, `+1 ${MINERALS[id].name}`, MINERALS[id].color);
        burst(ship.x, ship.y, MINERALS[id].color, 8, 90);
        if (p.rareLeft === 0 && p.oreLeft === 0) {
          events |= EVENT_DEPLETED;
          log(`${p.name} is mined out.`);
        }
      }
    } else {
      state.mining = null;
    }

    // --- Docking ---
    const sd = dist(ship.x, ship.y, station.x, station.y);
    if (ctrl.dock && sd < DOCK_RANGE && curSpeed < DOCK_MAX_SPEED) {
      state.docked = true;
      state.scanning = null;
      state.mining = null;
      events |= EVENT_DOCK;
      // Rare minerals in the hold are secured in the station vault.
      const rares = state.cargo.filter((c) => RARE_IDS.includes(c));
      for (const id of rares) {
        if (!state.secured.includes(id)) {
          state.secured.push(id);
          log(`Secured 1 × ${MINERALS[id].name} at Haven Station (${state.secured.length}/5).`);
        }
      }
      state.cargo = state.cargo.filter((c) => !RARE_IDS.includes(c));
      log('Docked at Haven Station.');
      if (state.secured.length >= 5) {
        state.won = true;
        events |= EVENT_WIN;
        log('All 5 rare minerals secured. Mission complete!');
      }
    }

    // --- Out of fuel: drifting to a stop far from home ends the run ---
    if (state.fuel <= 0) {
      if (curSpeed < 8) {
        state.strandedTimer += dt;
        if (state.strandedTimer > 6) {
          state.over = true;
          state.overReason = 'stranded';
          log('Fuel gone, drifting cold. The rescue beacon went unanswered.');
          return events | EVENT_OVER;
        }
      } else {
        state.strandedTimer = 0;
      }
    } else {
      state.strandedTimer = 0;
    }
    return events;
  }

  function ambient(dt) {
    // Title-screen drift: the system turns, nothing else happens.
    for (const p of state.planets) p.angle += p.orbitSpeed * dt;
    state.stationAngle += 0.02 * dt;
    for (const rock of state.asteroids) {
      rock.angle += rock.speed * dt;
      rock.rot += rock.rotSpeed * dt;
      rock.x = WORLD_CX + Math.cos(rock.angle) * rock.orbitR;
      rock.y = WORLD_CY + Math.sin(rock.angle) * rock.orbitR;
    }
    state.elapsed += dt;
  }

  reset();

  return {
    state,
    reset,
    step,
    ambient,
    stationPos,
    planetPos,
    maxFuel,
    maxShield,
    maxCargo,
    maxSpeed,
    scanRange,
    cargoCount,
    log,
    sunPos: () => ({ x: WORLD_CX, y: WORLD_CY, r: SUN_RADIUS }),
  };
}
