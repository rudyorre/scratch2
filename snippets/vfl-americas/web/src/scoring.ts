import type { EventRules, PlayerView, SlotType } from './types';

export interface DraftSlot {
  slotType: SlotType;
  label: string;
  playerId: string | null;
  isIgl: boolean;
}

export function emptyDraftSlots(): DraftSlot[] {
  return [
    { slotType: 'duelist', label: 'Duelist', playerId: null, isIgl: false },
    { slotType: 'initiator', label: 'Initiator', playerId: null, isIgl: false },
    { slotType: 'controller', label: 'Controller', playerId: null, isIgl: false },
    { slotType: 'sentinel', label: 'Sentinel', playerId: null, isIgl: false },
    { slotType: 'wildcard', label: 'Wildcard 1', playerId: null, isIgl: false },
    { slotType: 'wildcard', label: 'Wildcard 2', playerId: null, isIgl: false },
  ];
}

export function killPointsForMap(kills: number): number {
  if (kills <= 0) return -3;
  if (kills <= 4) return -1;
  if (kills < 10) return 0;
  return Math.floor((kills - 5) / 5);
}

export function simulateMatchScore(params: {
  mapKills: number[];
  k4: number;
  k5: number;
  mapScores: Array<[number, number]>; // [myScore, oppScore]
  rating: number;
  ratingRank: number; // 1, 2, 3, or 0 for unranked
  isIgl: boolean;
}): { killPoints: number; mapPoints: number; bonusPoints: number; total: number; finalWithIgl: number } {
  let killPoints = params.k4 * 1 + params.k5 * 3;
  for (const k of params.mapKills) {
    killPoints += killPointsForMap(k);
  }

  let mapPoints = 0;
  let wins = 0;
  let losses = 0;
  for (const [myS, opS] of params.mapScores) {
    const diff = myS - opS;
    if (myS > opS) {
      wins++;
      mapPoints += 1;
      if (myS === 13 && opS === 0) mapPoints += 5;
      else if (diff >= 10) mapPoints += 2;
      else if (diff >= 5) mapPoints += 1;
    } else if (myS < opS) {
      losses++;
      if (myS === 0 && opS === 13) mapPoints -= 5;
      else if (diff <= -10) mapPoints -= 1;
    }
  }
  if (wins === 2 && losses === 0) mapPoints += 2;
  else if (wins === 3 && losses === 0) mapPoints += 4;
  else if (wins === 3 && losses === 1) mapPoints += 1;

  let bonusPoints = params.ratingRank === 1 ? 3 : params.ratingRank === 2 ? 2 : params.ratingRank === 3 ? 1 : 0;
  if (params.rating >= 2.0) bonusPoints += 3;
  else if (params.rating >= 1.75) bonusPoints += 2;
  else if (params.rating >= 1.5) bonusPoints += 1;

  const total = killPoints + mapPoints + bonusPoints;
  return { killPoints, mapPoints, bonusPoints, total, finalWithIgl: params.isIgl ? total * 2 : total };
}

export function validateDraft(
  slots: DraftSlot[],
  playersById: Map<string, PlayerView>,
  rules: EventRules,
  baselineIds: string[],
  unlimitedTransfers: boolean
): {
  totalCost: number;
  filledCount: number;
  transfersUsed: number;
  errors: string[];
  teamCounts: Map<string, number>;
} {
  const errors: string[] = [];
  const seen = new Set<string>();
  const teamCounts = new Map<string, number>();
  let totalCost = 0;
  let iglCount = 0;
  let filledCount = 0;

  for (const s of slots) {
    if (!s.playerId) continue;
    const p = playersById.get(s.playerId);
    if (!p) continue;
    filledCount++;
    if (seen.has(p.id)) errors.push(`Duplicate player ${p.name}.`);
    seen.add(p.id);
    totalCost += p.price;
    teamCounts.set(p.teamId, (teamCounts.get(p.teamId) ?? 0) + 1);
    if (s.isIgl) iglCount++;
  }

  totalCost = Math.round(totalCost * 10) / 10;
  if (filledCount < rules.maxPlayersInTeam) {
    errors.push(`Pick all ${rules.maxPlayersInTeam} players (${filledCount}/${rules.maxPlayersInTeam}).`);
  }
  if (totalCost > rules.maxBudget + 1e-9) {
    errors.push(`Over budget: ${totalCost.toFixed(1)} / ${rules.maxBudget.toFixed(1)} VP.`);
  }
  if (filledCount === rules.maxPlayersInTeam && iglCount !== 1) {
    errors.push('Select 1 IGL (2× points captain).');
  }
  for (const [tid, cnt] of teamCounts.entries()) {
    if (cnt > rules.maxPlayersPerVctTeam) {
      const sample = [...playersById.values()].find((p) => p.teamId === tid);
      errors.push(`Max ${rules.maxPlayersPerVctTeam} players from ${sample?.teamShort ?? tid} (have ${cnt}).`);
    }
  }

  let transfersUsed = 0;
  if (baselineIds.length > 0) {
    const baseSet = new Set(baselineIds);
    for (const pid of seen) {
      if (!baseSet.has(pid)) transfersUsed++;
    }
    if (!unlimitedTransfers && transfersUsed > rules.transfersPerGameweek) {
      errors.push(`Too many transfers: ${transfersUsed}/${rules.transfersPerGameweek} free.`);
    }
  }

  return { totalCost, filledCount, transfersUsed, errors, teamCounts };
}

// Auto-fills a legal <= 50 VP high-value Americas squad (uses Kickoff avg pts when live, else recent VLR form).
export function autoFillSquad(players: PlayerView[], rules: EventRules): DraftSlot[] {
  const slots = emptyDraftSlots();
  const scoreFor = (p: PlayerView) =>
    p.analytics.avgPoints > 0
      ? p.analytics.valueRating * 2 + p.analytics.avgPoints
      : p.recentRating * 10 + p.recentKpr * 8 - p.price * 0.25;
  const ranked = [...players].sort((a, b) => scoreFor(b) - scoreFor(a));
  const used = new Set<string>();
  const teamCnt = new Map<string, number>();
  let spent = 0;
  const minPrice = Math.min(...players.map((p) => p.price));

  for (let i = 0; i < slots.length; i++) {
    const sl = slots[i];
    const remainingSlots = slots.length - 1 - i;
    const maxAffordable = rules.maxBudget - spent - remainingSlots * minPrice;
    const pool = ranked.filter(
      (p) =>
        !used.has(p.id) &&
        (sl.slotType === 'wildcard' || p.role === sl.slotType) &&
        (teamCnt.get(p.teamId) ?? 0) < rules.maxPlayersPerVctTeam &&
        p.price <= maxAffordable + 1e-9
    );
    const pick = pool[0] ??
      [...players]
        .sort((a, b) => a.price - b.price)
        .find(
          (p) =>
            !used.has(p.id) &&
            (sl.slotType === 'wildcard' || p.role === sl.slotType) &&
            (teamCnt.get(p.teamId) ?? 0) < rules.maxPlayersPerVctTeam
        );
    if (pick) {
      sl.playerId = pick.id;
      used.add(pick.id);
      teamCnt.set(pick.teamId, (teamCnt.get(pick.teamId) ?? 0) + 1);
      spent = Math.round((spent + pick.price) * 10) / 10;
    }
  }

  // Crown the strongest starter as IGL.
  let bestIdx = 0;
  let bestScore = -Infinity;
  slots.forEach((sl, idx) => {
    const p = players.find((x) => x.id === sl.playerId);
    if (p) {
      const s = p.analytics.avgPoints > 0 ? p.analytics.avgPoints : p.recentRating;
      if (s > bestScore) {
        bestScore = s;
        bestIdx = idx;
      }
    }
  });
  if (slots[bestIdx]?.playerId) slots[bestIdx].isIgl = true;
  return slots;
}
