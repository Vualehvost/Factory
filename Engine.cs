using System;
using System.Collections.Generic;
using System.Linq;
using System.Collections.Concurrent;

namespace RobotFactoryBot;

public record struct RobotSpec(string Color, bool Handles);

public class RunSession
{
    public StartRequest Config { get; }
    public Dictionary<string, BuyerModel> Buyers { get; } = new();
    public List<RobotSpec> AllRobotSpecs { get; } = new();
    public Dictionary<string, int> ItemArrivalTick { get; } = new();
    // Predictions are used for planning only; the arena snapshot remains authoritative.
    public Dictionary<string, RobotSpec> PendingProduction { get; } = new();
    public Dictionary<string, string> PendingOffers { get; } = new();
    public Dictionary<string, (string BuyerId, RobotSpec Spec)> PendingOfferSpecs { get; } = new();

    private int _lastSeq = -1;
    private EventResponse _lastResponse = new();
    private readonly Dictionary<int, EventResponse> _responses = new();
    private readonly object _lock = new();

    public RunSession(StartRequest config)
    {
        Config = config;

        var colors = new List<string> { "red", "green", "blue" };
        if (config.Attributes.TryGetValue("color", out var colorElems) && colorElems.Count > 0)
            colors = colorElems.Select(e => e.GetString() ?? "red").ToList();

        var handlesList = new List<bool> { false, true };
        if (config.Attributes.TryGetValue("handles", out var handleElems) && handleElems.Count > 0)
            handlesList = handleElems.Select(e => e.GetBoolean()).ToList();

        foreach (var c in colors)
            foreach (var h in handlesList)
                AllRobotSpecs.Add(new RobotSpec(c, h));

        foreach (var buyerId in config.Buyers)
            Buyers[buyerId] = new BuyerModel(buyerId, AllRobotSpecs, config.PriceCeiling);
    }

    public EventResponse ProcessEvent(EventRequest req)
    {
        lock (_lock)
        {
            if (_responses.TryGetValue(req.Seq, out var cached)) return cached;
            // Do not roll back learning when an uncached stale event arrives.
            if (req.Seq < _lastSeq) return new EventResponse();

            foreach (var report in req.Report ?? new List<CommandReport>())
            {
                if (report.Ok || report.Cmd < 0 || report.Cmd >= _lastResponse.Commands.Count) continue;
                var command = _lastResponse.Commands[report.Cmd];
                if (command.Cmd == "start" && command.MachineId != null)
                    PendingProduction.Remove(command.MachineId);
                if (command.Cmd == "offer" && command.ItemId != null)
                    PendingOffers.Remove(command.ItemId);
            }
            var activeMachines = req.State.Machines.Where(m => m.BusyUntil.HasValue).Select(m => m.Id).ToHashSet();
            foreach (var id in PendingProduction.Keys.ToList())
                if (!activeMachines.Contains(id)) PendingProduction.Remove(id);
            var present = req.State.Storage.Items.Select(i => i.Id).ToHashSet();
            foreach (var id in PendingOffers.Keys.ToList())
                if (!present.Contains(id)) PendingOffers.Remove(id);
            if (req.Event.Type == "sale_result")
            {
                var itemId = req.Event.ItemId ?? req.Event.Item?.Id;
                if (itemId != null) PendingOffers.Remove(itemId);
                else if (req.Event.BuyerId != null)
                    foreach (var id in PendingOffers.Where(p => p.Value == req.Event.BuyerId).Select(p => p.Key).ToList())
                        PendingOffers.Remove(id);
            }

            var response = FactoryEngine.Decide(this, req);
            foreach (var id in PendingOfferSpecs.Keys.ToList())
                if (!PendingOffers.ContainsKey(id)) PendingOfferSpecs.Remove(id);
            _lastSeq = req.Seq;
            _lastResponse = response;
            _responses[req.Seq] = response;
            return response;
        }
    }

    public int Duration(string machineId, int fallback) =>
        Config.Machines.FirstOrDefault(m => m.Id == machineId)?.Ops.FirstOrDefault()?.Duration ?? fallback;
}

public class BuyerModel
{
    public string BuyerId { get; }
    private readonly Dictionary<RobotSpec, PriceRange> _ranges = new();
    private readonly Dictionary<RobotSpec, double> _lastOfferedPrice = new();
    private readonly double _priceCeiling;

    public class PriceRange
    {
        public double Low { get; set; }
        public double High { get; set; }
        public bool Confirmed { get; set; }
        public int Refusals { get; set; }
        public double? LastSoldPrice { get; set; }
    }

    public BuyerModel(string buyerId, List<RobotSpec> allSpecs, double priceCeiling)
    {
        BuyerId = buyerId;
        _priceCeiling = priceCeiling;

        foreach (var spec in allSpecs)
        {
            _ranges[spec] = new PriceRange
            {
                Low = 0.0,
                High = Math.Min(75.0, priceCeiling),
                Confirmed = false
            };
        }
    }

    public void RecordOfferAttempt(RobotSpec spec, double minPrice)
    {
        _lastOfferedPrice[spec] = minPrice;
    }

    public void UpdateFromSaleResult(RobotSpec spec, string outcome, double? soldPrice, string? reason)
    {
        if (reason == "cooldown") return;
        if (!_ranges.TryGetValue(spec, out var range)) return;

        if (outcome == "sold" && soldPrice.HasValue)
        {
            double p = soldPrice.Value;
            range.LastSoldPrice = p;
            range.Confirmed = true;
            range.Refusals = 0;

            // p = base * noise, noise in [0.98, 1.02]. Keep a cent for protocol rounding.
            range.Low = Math.Max(range.Low, Math.Max(0, p - 0.01) / 1.02);
            range.High = Math.Min(range.High, (p + 0.01) / 0.98);

            // Логический вывод для других типов этого же покупателя:
            // One mismatching attribute can still pay up to 75 * 0.60 * 1.02 = 45.90.
            // Тогда любой робот с d=2 (другой цвет И другие ручки) стоит строго 0!
            if (p - 0.01 > 45.90)
            {
                foreach (var other in _ranges.Keys.ToList())
                {
                    int dist = Distance(spec, other);
                    if (dist == 2)
                    {
                        _ranges[other].Low = 0;
                        _ranges[other].High = 0;
                        _ranges[other].Confirmed = true;
                    }
                    else if (dist == 1 && !_ranges[other].Confirmed)
                    {
                        // При d=1 цена = Pmax * f, где f in [0.30, 0.60]
                        _ranges[other].Low = Math.Max(_ranges[other].Low, p * 0.29);
                        _ranges[other].High = Math.Min(_ranges[other].High, p * 0.62);
                    }
                }
            }
        }
        else if (outcome == "refused" && reason == "below_min_price")
        {
            range.Refusals++;
            if (_lastOfferedPrice.TryGetValue(spec, out double attempted))
            {
                // A refusal bounds the base price after accounting for a negative price shock.
                range.High = Math.Min(range.High, (attempted + 0.01) / 0.98);

                // The cheapest d=1 match pays 45 * .30 * .98 = 13.23, before rounding.
                if (attempted <= 13.0)
                {
                    range.Low = 0;
                    range.High = 0;
                    range.Confirmed = true;
                }
                else if (range.Low >= range.High)
                {
                    range.Low = Math.Max(0, range.High - 3.0);
                }
            }
        }
    }

    private static int Distance(RobotSpec a, RobotSpec b)
    {
        int d = 0;
        if (a.Color != b.Color) d++;
        if (a.Handles != b.Handles) d++;
        return d;
    }

    /// <summary>
    /// Возвращает (Ожидаемая выручка, minPrice для offer, Вероятность успеха).
    /// </summary>
    public (double ExpectedValue, double OfferMinPrice, double WinProb) EvaluateOffer(RobotSpec spec, int ticksLeft)
    {
        var r = _ranges[spec];

        // A successful sale bounds the base price; use its lower bound for a safe offer.
        if (r.Confirmed)
        {
            if (r.High < 13.0) return (0.0, 0.0, 0.0);
            double safePrice = Math.Max(0, Math.Floor(r.Low * 0.98 * 100) / 100);
            return ((r.Low + r.High) / 2, safePrice, 0.98);
        }

        // Below the minimum probe price this variant is no longer worth probing.
        if (r.High < 13.0)
        {
            return (0.0, 0.0, 0.0);
        }

        double effLow = Math.Max(r.Low, 13.0);
        double effHigh = r.High;
        double offerPrice;

        // Первый пробный выстрел по неизвестному типу:
        // Ставим 42.5 — это ниже минимального Pmax (45 * 0.98 = 44.1), но выше среднего Pmax*f (~27).
        // Так мы за 1 шаг выясняем, идеальный ли это робот для покупателя!
        if (effHigh > 45.0 && effLow < 42.0 && r.Refusals == 0)
        {
            offerPrice = 42.5;
        }
        else
        {
            // Классическое деление пополам
            offerPrice = Math.Floor((effLow + effHigh) * 0.5);
        }

        offerPrice = Math.Clamp(offerPrice, 13.0, _priceCeiling);

        // Оценка ценности предложения (ожидаемая цена + ценность разведки)
        double midEstimate = (effLow + effHigh) * 0.5;
        // An untested high-value buyer must remain competitive with a known good one.
        double explorationBonus = (ticksLeft > 50 && r.Refusals < 3) ? (effHigh - effLow) * 0.60 : 0.0;
        double score = midEstimate + explorationBonus;

        return (score, offerPrice, 0.5);
    }

    public double GetBestKnownOrPotentialPrice(RobotSpec spec)
    {
        var r = _ranges[spec];
        if (r.Confirmed) return r.High < 13.5 ? 0.0 : (r.Low + r.High) / 2;
        if (r.High < 13.5) return 0.0;
        return (Math.Max(r.Low, 13.0) + r.High) * 0.5;
    }

    public IEnumerable<DebugBelief> GetDebugBeliefs()
    {
        foreach (var kvp in _ranges)
        {
            yield return new DebugBelief
            {
                BuyerId = BuyerId,
                Color = kvp.Key.Color,
                Handles = kvp.Key.Handles,
                Low = Math.Round(kvp.Value.Low, 2),
                High = Math.Round(kvp.Value.High, 2)
            };
        }
    }
}

public static class FactoryEngine
{
    private static readonly ConcurrentDictionary<string, RunSession> Sessions = new();

    public static void StartRun(StartRequest request)
    {
        Sessions[request.RunId] = new RunSession(request);
    }

    public static EventResponse HandleEvent(string runId, EventRequest request)
    {
        if (!Sessions.TryGetValue(runId, out var session))
        {
            session = new RunSession(new StartRequest
            {
                RunId = runId,
                Capacity = request.State.Storage.Capacity,
                Buyers = request.State.Buyers.Select(b => b.Id).ToList()
            });
            Sessions[runId] = session;
        }

        return session.ProcessEvent(request);
    }

    public static void FinishRun(string runId) => Sessions.TryRemove(runId, out _);

    public static DebugResponse? GetDebug(string runId)
    {
        if (!Sessions.TryGetValue(runId, out var session)) return null;
        return new DebugResponse
        {
            Beliefs = session.Buyers.Values.SelectMany(b => b.GetDebugBeliefs()).ToList(),
            Note = "Noise-aware ranges; pipeline-aware planning; buyer cooldown scheduling (v2)"
        };
    }

    public static EventResponse Decide(RunSession session, EventRequest req)
    {
        var commands = new List<FactoryCommand>();
        var state = req.State;
        int t = req.T;
        int ticksLeft = Math.Max(0, session.Config.Horizon - t);
        int assembleTicks = session.Duration("m-assemble", 3);
        int paintTicks = session.Duration("m-paint", 3);
        int cutTicks = session.Duration("m-cut", 2);
        int handleTicks = session.Duration("m-handles", 2);
        int rawTicks = paintTicks + assembleTicks;
        int fullTicks = cutTicks + rawTicks;

        // Запоминаем время появления предметов на складе, чтобы отслеживать залежавшиеся
        foreach (var item in state.Storage.Items)
        {
            session.ItemArrivalTick.TryAdd(item.Id, t);
        }

        // 1. Обновление рынка по результатам сделки
        if (req.Event.Type == "sale_result" && req.Event.BuyerId != null)
        {
            var item = req.Event.Item ?? state.Storage.Items.FirstOrDefault(i => i.Id == req.Event.ItemId);
            RobotSpec? observed = item?.GetColor() is string color && item.GetHandles() is bool handles
                ? new RobotSpec(color, handles) : null;
            if (!observed.HasValue && req.Event.ItemId != null &&
                session.PendingOfferSpecs.TryGetValue(req.Event.ItemId, out var pending) && pending.BuyerId == req.Event.BuyerId)
                observed = pending.Spec;
            if (!observed.HasValue)
                foreach (var offer in session.PendingOfferSpecs.Values)
                    if (offer.BuyerId == req.Event.BuyerId) { observed = offer.Spec; break; }
            if (observed.HasValue && session.Buyers.TryGetValue(req.Event.BuyerId, out var buyerModel))
            {
                buyerModel.UpdateFromSaleResult(
                    observed.Value,
                    req.Event.Outcome ?? "refused",
                    req.Event.Price,
                    req.Event.Reason
                );
            }
        }

        var availableItems = state.Storage.Items.Where(i => !session.PendingOffers.ContainsKey(i.Id)).ToList();
        var busyMachines = state.Machines
            .Where(m => m.BusyUntil.HasValue)
            .Select(m => m.Id)
            .ToHashSet();
        var busyBuyers = state.Buyers
            .Where(b => b.CooldownUntil.HasValue)
            .Select(b => b.Id)
            .ToHashSet();
        foreach (var buyerId in session.PendingOffers.Values) busyBuyers.Add(buyerId);
        int freeStorage = state.Storage.Free;

        // 2. Приём поставок (supply)
        if (req.Event.Type == "supply" && req.Event.Item != null && freeStorage > 0)
        {
            var item = req.Event.Item;
            double price = req.Event.Price ?? 0;

            if (ShouldAcceptSupply(session, req, item, price, availableItems, freeStorage, ticksLeft))
            {
                commands.Add(FactoryCommand.Accept(item.Id));
                availableItems.Add(item);
                session.ItemArrivalTick[item.Id] = t;
                freeStorage--;
            }
        }

        // 3. Продажа готовых роботов
        var robots = availableItems.Where(i => i.Kind == "robot").ToList();
        foreach (var robot in robots)
        {
            var color = robot.GetColor();
            var handles = robot.GetHandles();
            if (color == null || !handles.HasValue) continue;

            var spec = new RobotSpec(color, handles.Value);
            string? bestBuyer = null;
            double bestScore = double.MinValue;
            double bestMinPrice = 0;

            foreach (var buyer in session.Buyers.Values)
            {
                if (busyBuyers.Contains(buyer.BuyerId)) continue;

                var (score, minPrice, _) = buyer.EvaluateOffer(spec, ticksLeft);
                if (score > 13.5 && score > bestScore)
                {
                    bestScore = score;
                    bestBuyer = buyer.BuyerId;
                    bestMinPrice = minPrice;
                }
            }

            int age = t - session.ItemArrivalTick.GetValueOrDefault(robot.Id, t);

            double currentValue = bestBuyer == null ? 0 : bestScore;
            double holdingFee = session.Config.StorageFee.GetValueOrDefault("robot", 0.5);
            bool waitForBuyer = session.Buyers.Values.Any(buyer =>
            {
                if (!busyBuyers.Contains(buyer.BuyerId)) return false;
                int delay = (state.Buyers.FirstOrDefault(b => b.Id == buyer.BuyerId)?.CooldownUntil ?? t) - t;
                return delay > 0 && delay <= ticksLeft && freeStorage > 1 &&
                    buyer.EvaluateOffer(spec, ticksLeft).ExpectedValue - delay * holdingFee > currentValue + 2.0;
            });
            if (waitForBuyer) continue;

            if (bestBuyer != null)
            {
                commands.Add(FactoryCommand.Offer(bestBuyer, robot.Id, bestMinPrice));
                session.Buyers[bestBuyer].RecordOfferAttempt(spec, bestMinPrice);
                session.PendingOffers[robot.Id] = bestBuyer;
                session.PendingOfferSpecs[robot.Id] = (bestBuyer, spec);
                busyBuyers.Add(bestBuyer);
                availableItems.Remove(robot);
            }
            else if (ticksLeft < 8 || AllBuyersRejectSpec(session, spec) || (freeStorage <= 2 && age > 20))
            {
                // Утилизируем неликвидного робота, чтобы не платить 0.5/такт за хранение
                commands.Add(FactoryCommand.Discard(robot.Id));
                availableItems.Remove(robot);
                freeStorage++;
            }
        }

        // Оцениваем спрос на каждую из 6 моделей роботов
        var specDemand = CalculateSpecDemand(session, availableItems);

        // 4. Запуск станков

        // 4.1. Сборка (m-assemble): окрашенный body + control -> robot
        if (!busyMachines.Contains("m-assemble") && ticksLeft >= assembleTicks)
        {
            var paintedBodies = availableItems
                .Where(i => i.Kind == "body" && i.GetColor() != null)
                .OrderByDescending(b => specDemand.GetValueOrDefault(new RobotSpec(b.GetColor()!, b.GetHandles() ?? false), 0))
                .ToList();
            var control = availableItems.FirstOrDefault(i => i.Kind == "control");

            // Не собираем нового робота, если на складе уже пылятся 3 непроданных робота
            if (paintedBodies.Count > 0 && control != null && robots.Count < 3)
            {
                var body = paintedBodies[0];
                commands.Add(FactoryCommand.Start("m-assemble", "assemble", body.Id, control.Id));
                session.PendingProduction["m-assemble"] = new RobotSpec(body.GetColor()!, body.GetHandles() ?? false);
                busyMachines.Add("m-assemble");
                availableItems.Remove(body);
                availableItems.Remove(control);
                freeStorage++;
            }
        }

        // 4.2. Установка ручек (m-handles): БЕЗ принудительного добавления!
        if (!busyMachines.Contains("m-handles") && ticksLeft >= handleTicks + rawTicks)
        {
            var rawBody = availableItems.FirstOrDefault(i =>
                i.Kind == "body" && i.GetColor() == null && (i.GetHandles() == false));

            if (rawBody != null)
            {
                double maxWithHandles = specDemand.Where(x => x.Key.Handles).Select(x => x.Value).DefaultIfEmpty(0).Max();
                double maxWithoutHandles = specDemand.Where(x => !x.Key.Handles).Select(x => x.Value).DefaultIfEmpty(0).Max();

                // Reserve the body before paint when the handle variant covers its extra cost.
                if (maxWithHandles > 18.0 && maxWithHandles > maxWithoutHandles + 2.0)
                {
                    commands.Add(FactoryCommand.Start("m-handles", "add-handles", rawBody.Id));
                    busyMachines.Add("m-handles");
                    availableItems.Remove(rawBody);
                }
            }
        }

        // 4.3. Покраска (m-paint)
        if (!busyMachines.Contains("m-paint") && ticksLeft >= rawTicks)
        {
            var unpaintedBodies = availableItems
                .Where(i => i.Kind == "body" && i.GetColor() == null)
                .ToList();

            if (unpaintedBodies.Count > 0)
            {
                Item? bestBody = null;
                string bestColor = "red";
                double bestScore = double.MinValue;

                foreach (var body in unpaintedBodies)
                {
                    bool hasHandles = body.GetHandles() ?? false;
                    foreach (var color in new[] { "red", "green", "blue" })
                    {
                        double score = specDemand.GetValueOrDefault(new RobotSpec(color, hasHandles), 0);
                        if (score > bestScore)
                        {
                            bestScore = score;
                            bestBody = body;
                            bestColor = color;
                        }
                    }
                }

                if (bestBody != null)
                {
                    commands.Add(FactoryCommand.Start("m-paint", $"paint-{bestColor}", bestBody.Id));
                    session.PendingProduction["m-paint"] = new RobotSpec(bestColor, bestBody.GetHandles() ?? false);
                    busyMachines.Add("m-paint");
                    availableItems.Remove(bestBody);
                }
            }
        }

        // 4.4. Резка (m-cut): sheet -> raw body
        if (!busyMachines.Contains("m-cut") && ticksLeft >= fullTicks)
        {
            var sheet = availableItems.FirstOrDefault(i => i.Kind == "sheet");
            int currentBodies = availableItems.Count(i => i.Kind == "body");

            if (sheet != null && currentBodies < 3)
            {
                commands.Add(FactoryCommand.Start("m-cut", "cut", sheet.Id));
                busyMachines.Add("m-cut");
                availableItems.Remove(sheet);
            }
        }

        // 5. Аварийная очистка склада от перекоса в сырье
        if (freeStorage <= 1)
        {
            int sheets = availableItems.Count(i => i.Kind == "sheet");
            int controls = availableItems.Count(i => i.Kind == "control");

            if (sheets > controls + 1)
            {
                var item = availableItems.FirstOrDefault(i => i.Kind == "sheet");
                if (item != null) { commands.Add(FactoryCommand.Discard(item.Id)); freeStorage++; }
            }
            else if (controls > sheets + 1)
            {
                var item = availableItems.FirstOrDefault(i => i.Kind == "control");
                if (item != null) { commands.Add(FactoryCommand.Discard(item.Id)); freeStorage++; }
            }
        }

        return new EventResponse { Commands = commands };
    }

    private static bool ShouldAcceptSupply(RunSession session, EventRequest req, Item item, double price, List<Item> inventory, int freeStorage, int ticksLeft)
    {
        int assemble = session.Duration("m-assemble", 3);
        int raw = session.Duration("m-paint", 3) + assemble;
        int full = session.Duration("m-cut", 2) + raw;
        if (ticksLeft < assemble) return false;

        int sheetsAndBodies = inventory.Count(i => i.Kind == "sheet" || i.Kind == "body");
        int controls = inventory.Count(i => i.Kind == "control");
        int robots = inventory.Count(i => i.Kind == "robot");

        // Если на складе уже много непроданных роботов — ставим закупку на паузу
        if (robots >= 3 && freeStorage <= 4) return false;

        if (item.Kind == "sheet")
        {
            if (ticksLeft < full) return false;
            if (sheetsAndBodies >= 4) return false;
            if (freeStorage <= 2 && sheetsAndBodies > controls) return false;
            return price <= 6.0;
        }

        if (item.Kind == "control")
        {
            bool canUseControl = ticksLeft >= full ||
                inventory.Any(i => i.Kind == "body" && (i.GetColor() != null ? assemble : raw) <= ticksLeft) ||
                req.State.Machines.Any(m => m.BusyUntil.HasValue &&
                    new[] { "m-paint", "m-handles", "m-cut" }.Contains(m.Id) &&
                    m.BusyUntil.Value - req.T + (m.Id == "m-paint" ? assemble : raw) <= ticksLeft);
            if (!canUseControl) return false;
            if (controls >= 4) return false;
            if (freeStorage <= 2 && controls > sheetsAndBodies) return false;
            return price <= 5.0;
        }

        return freeStorage > 2;
    }

    private static Dictionary<RobotSpec, double> CalculateSpecDemand(RunSession session, List<Item> inventory)
    {
        var scores = new Dictionary<RobotSpec, double>();

        foreach (var spec in session.AllRobotSpecs)
        {
            // Score the marginal robot: already committed units take the best buyer slots.
            var prices = session.Buyers.Values
                .Select(b => b.GetBestKnownOrPotentialPrice(spec))
                .OrderByDescending(p => p)
                .ToList();

            // Include paint and assembly jobs so the same robot is not planned twice.
            int inPipeline = inventory.Count(i =>
                (i.Kind == "robot" || (i.Kind == "body" && i.GetColor() != null)) &&
                i.GetColor() == spec.Color &&
                (i.GetHandles() ?? false) == spec.Handles);

            inPipeline += session.PendingProduction.Values.Count(s => s == spec);
            double marginalPrice = prices.Count == 0 ? 0 : prices[Math.Min(inPipeline, prices.Count - 1)];
            double holdingPenalty = Math.Max(0, inPipeline - prices.Count + 1) *
                session.Config.BuyerCooldown * session.Config.StorageFee.GetValueOrDefault("robot", 0.5);
            scores[spec] = marginalPrice - holdingPenalty;
        }

        return scores;
    }

    private static bool AllBuyersRejectSpec(RunSession session, RobotSpec spec)
    {
        return session.Buyers.Values.All(b => b.GetBestKnownOrPotentialPrice(spec) < 13.5);
    }
}

