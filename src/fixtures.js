// Demo fixtures for the sportsbook (GET /api/sports/fixtures).
// DEMO DATA — not a live odds feed. The eventIds are stable (sr:match:*),
// the kickoff times are computed relative to "now" so the list never goes
// stale. Swap this module for a real feed (e.g. Sportradar) when one exists:
// the shape the frontend + POST /api/bets consume is the same.
const HOUR = 3600000;

function fixture(eventId, league, home, away, startInHours, o1, ox, o2, ouOver, ouUnder) {
  return {
    eventId, league, homeTeam: home, awayTeam: away,
    startInHours,
    markets: {
      '1X2': [
        { outcome: 'Home', label: '1', odds: o1 },
        { outcome: 'Draw', label: 'X', odds: ox },
        { outcome: 'Away', label: '2', odds: o2 },
      ],
      'Over/Under 2.5': [
        { outcome: 'Over', label: 'Over 2.5', odds: ouOver },
        { outcome: 'Under', label: 'Under 2.5', odds: ouUnder },
      ],
      'Double Chance': [
        { outcome: '1X', label: '1X', odds: +(1 / (1 / o1 + 1 / ox) * 0.96).toFixed(2) },
        { outcome: '12', label: '12', odds: +(1 / (1 / o1 + 1 / o2) * 0.96).toFixed(2) },
        { outcome: 'X2', label: 'X2', odds: +(1 / (1 / ox + 1 / o2) * 0.96).toFixed(2) },
      ],
    },
  };
}

const FIXTURES = [
  fixture('sr:match:100001', 'Ghana — Premier League', 'Hearts of Oak', 'Asante Kotoko', 2, 2.40, 3.10, 3.00, 2.05, 1.75),
  fixture('sr:match:100002', 'Ghana — Premier League', 'Medeama SC', 'Aduana Stars', 4, 1.85, 3.40, 4.20, 1.95, 1.80),
  fixture('sr:match:100003', 'Ghana — Premier League', 'Great Olympics', 'Berekum Chelsea', 26, 2.10, 3.20, 3.60, 2.00, 1.78),
  fixture('sr:match:100004', 'England — Premier League', 'Arsenal', 'Chelsea', 5, 1.95, 3.60, 4.00, 1.90, 1.85),
  fixture('sr:match:100005', 'England — Premier League', 'Liverpool', 'Man City', 7, 2.60, 3.50, 2.70, 1.85, 1.90),
  fixture('sr:match:100006', 'Spain — LaLiga', 'Real Madrid', 'Barcelona', 28, 2.30, 3.60, 3.10, 1.95, 1.80),
  fixture('sr:match:100007', 'Italy — Serie A', 'Inter', 'AC Milan', 30, 2.20, 3.40, 3.40, 2.05, 1.75),
  fixture('sr:match:100008', 'Germany — Bundesliga', 'Bayern Munich', 'Dortmund', 8, 1.70, 3.90, 5.00, 1.80, 1.95),
  fixture('sr:match:100009', 'UEFA — Champions League', 'PSG', 'Real Madrid', 50, 2.50, 3.60, 2.80, 1.90, 1.85),
  fixture('sr:match:100010', 'France — Ligue 1', 'Marseille', 'Lyon', 52, 2.05, 3.50, 3.70, 2.00, 1.78),
];

function listFixtures() {
  const now = Date.now();
  return FIXTURES.map((f) => ({
    eventId: f.eventId, league: f.league, homeTeam: f.homeTeam, awayTeam: f.awayTeam,
    matchStartTime: now + f.startInHours * HOUR, markets: f.markets,
  }));
}

module.exports = { listFixtures };
