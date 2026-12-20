#include "Engine.h"
#include <algorithm>
#include <cmath>
#include <iostream>
#include <set>

namespace
{
using namespace juce;
constexpr double epsilon = 0.00001;

var obj (std::initializer_list<std::pair<Identifier, var>> items)
{
    var r (new DynamicObject());
    for (auto& [key, value] : items) r.getDynamicObject()->setProperty (key, value);
    return r;
}

bool numeric (const var& v)
{
    return (v.isDouble() || v.isInt() || v.isInt64()) && std::isfinite ((double) v)
           && (double) v >= 0.0 && (double) v <= 1.0;
}

bool close (const var& value, double target)
{
    return numeric (value) && std::abs ((double) value - target) <= epsilon;
}

var readOne (Engine& e, const var& p)
{
    const auto reply = e.handle (obj ({{"op", "params"}, {"index", p["index"]}}));
    if (reply["params"].size() != 1 || reply["params"][0]["id"] != p["id"]) return {};
    return reply["params"][0];
}

var writeOne (Engine& e, const var& p, double target)
{
    Array<var> changes;
    changes.add (obj ({{"index", p["index"]}, {"id", p["id"]}, {"value", target}}));
    return e.handle (obj ({{"op", "set"}, {"changes", changes}}));
}

String skipReason (const var& p)
{
    if (! (bool) p["writable"]) return "read_only_or_hidden";
    if (! numeric (p["value"])) return "no_valid_baseline";
    auto name = p["name"].toString().trim().toLowerCase();
    if (name.isEmpty()) return "unnamed";
    if (name == "internal") return "undocumented_internal";
    if (name.startsWith ("analyzer") || name.startsWith ("display") || name.startsWith ("lock ")
        || name.startsWith ("show ") || name.startsWith ("interface:") || name.contains ("meter")
        || name == "knee display enabled" || name == "spectrum grab" || name == "correct gain behavior"
        || name == "loudness time scale" || name == "loudness integrated peak time scale")
        return "display_or_persistent_preference";
    for (const auto* word : {"midi", "learn", "pitch bend", "aftertouch", "channel pressure", "program change",
                              "bank select", "controller number", "all notes off", "mod wheel", "sustain pedal"})
        if (name.contains (word)) return "midi_control";
    for (const auto* word : {"authorize", "authorise", "license", "licence", "activate license", "register", "account",
                              "serial number", "website", "url", "support", "help", "update", "scan", "buy", "online",
                              "browser", "window", "toolbar", "fullscreen", "keyboard", "editor", "preferences", "settings",
                              "export", "import", "preset", "program", "store", "load file", "load sample", "file path", "save",
                              "randomize", "randomise", "undo", "redo", "reset", "factory", "record", "capture", "external link",
                              "open ", "open:", "display size", "theme", "interface size", "instance list", "instance name"})
        if (name.contains (word)) return "command_or_ui";
    return {};
}

double differentValue (const var& p)
{
    const double v = (double) p["value"];
    const int steps = (int) p["steps"];
    if (steps < 2) return v >= 0.5 ? v - 0.01 : v + 0.01;
    const double maxStep = steps - 1.0;
    const double shift = std::max (1.0, std::ceil (maxStep * 0.0001));
    return std::clamp (std::round (v * maxStep) + (v >= 0.5 ? -shift : shift), 0.0, maxStep) / maxStep;
}

Array<var> allRows (Engine& e, int count)
{
    Array<var> rows;
    std::set<String> ids;
    for (int i = 0; i < count; i += 256)
    {
        auto reply = e.handle (obj ({{"op", "params"}, {"offset", i}, {"limit", 256}}));
        auto* page = reply["params"].getArray();
        if (! page || (int) reply["total"] != count) return {};
        for (const auto& p : *page)
        {
            if ((int) p["index"] != rows.size() || ! ids.insert (p["id"].toString()).second) return {};
            rows.add (p);
        }
    }
    return rows;
}

var run (const String& path, bool sweep)
{
    Engine e;
    e.prepare (44100, 256, 2);
    const auto load = obj ({{"op", "load"}, {"path", path}});
    const auto status = e.handle (load);
    auto result = obj ({{"completed", false}, {"mode", sweep ? "write_verify_restore" : "catalogue"},
                        {"load", status}, {"tolerance", epsilon}, {"audioProcessed", false}});
    auto& out = *result.getDynamicObject();
    auto fail = [&] (const String& message) { out.setProperty ("error", message); return result; };
    if (status.hasProperty ("error")) return fail (status["error"].toString());
    const auto count = (int) status["count"];
    const auto initial = allRows (e, count);
    if (count == 0 || initial.size() != count) return fail ("Missing or ambiguous parameter list");
    Array<var> rows;
    int writable = 0, readOnly = 0, autoCount = 0, blocked = 0, tested = 0, exact = 0;
    int constrained = 0, unchanged = 0, failed = 0, restored = 0, regenerated = 0, sameDisplay = 0;
    int automatableExact = 0, automatableTested = 0;
    for (const auto& p : initial)
    {
        if ((bool) p["automatable"]) ++autoCount;
        if ((bool) p["writable"]) ++writable; else ++readOnly;
        auto row = obj ({{"index", p["index"]}, {"id", p["id"]}, {"name", p["name"]},
                         {"automatable", p["automatable"]}, {"writable", p["writable"]}, {"steps", p["steps"]}});
        auto& record = *row.getDynamicObject();
        rows.add (row);
        auto why = skipReason (p);
        if (! sweep || why.isNotEmpty())
        {
            if (why.isNotEmpty() && (bool) p["writable"]) ++blocked;
            record.setProperty ("status", why.isEmpty() ? "eligible" : why);
            continue;
        }
        auto before = readOne (e, p);
        if (before.isVoid() || ! numeric (before["value"]) || ! (bool) before["writable"]
            || before["name"] != p["name"])
        {
            ++blocked;
            record.setProperty ("status", "metadata_changed_or_unavailable");
            continue;
        }
        const double original = (double) before["value"];
        const double target = differentValue (before);
        if (std::abs (target - original) <= epsilon)
        {
            ++blocked;
            record.setProperty ("status", "no_distinct_step");
            continue;
        }
        ++tested;
        if ((bool) p["automatable"]) ++automatableTested;
        const auto write = writeOne (e, before, target);
        const auto after = readOne (e, before);
        const auto back = writeOne (e, before, original);
        const auto final = readOne (e, before);
        record.setProperty ("initial", original);
        record.setProperty ("initialText", before["text"]);
        record.setProperty ("requested", target);
        record.setProperty ("readback", after["value"]);
        record.setProperty ("readbackText", after["text"]);
        record.setProperty ("restoredValue", final["value"]);
        if (write.hasProperty ("error")) record.setProperty ("writeError", write["error"]);
        if (back.hasProperty ("error")) record.setProperty ("restoreError", back["error"]);
        if (! write.hasProperty ("error") && (bool) write["verified"] && close (after["value"], target))
        {
            ++exact;
            if ((bool) p["automatable"]) ++automatableExact;
            if (before["text"] == after["text"]) ++sameDisplay;
            record.setProperty ("status", "verified");
        }
        else if (close (after["value"], original))
        {
            ++unchanged;
            record.setProperty ("status", "unchanged");
        }
        else if (numeric (after["value"]) && ! close (after["value"], target))
        {
            ++constrained;
            record.setProperty ("status", "different_readback");
        }
        else
        {
            ++failed;
            record.setProperty ("status", "unverified");
        }
        const bool reverted = ! back.hasProperty ("error") && (bool) back["verified"] && close (final["value"], original);
        record.setProperty ("restored", reverted);
        if (reverted) ++restored;
        else
        {
            // Never carry a failed restoration into subsequent parameter tests.
            const auto next = e.handle (load);
            if (next.hasProperty ("error") || (int) next["count"] != count)
            {
                out.setProperty ("rows", rows);
                return fail ("Cannot reset disposable instance after a failed restoration");
            }
            ++regenerated;
        }
    }
    out.setProperty ("rows", rows);
    out.setProperty ("total", count);
    out.setProperty ("readOnlyOrHidden", readOnly);
    out.setProperty ("writable", writable);
    out.setProperty ("automatable", autoCount);
    out.setProperty ("skippedWritable", blocked);
    if (sweep)
    {
        const auto end = allRows (e, count);
        if (end.size() != count) return fail ("Final parameter catalogue unavailable");
        Array<var> drift;
        for (int i = 0; i < count; ++i)
        {
            const auto& a = initial.getReference (i);
            const auto& b = end.getReference (i);
            if (a["id"] != b["id"] || (numeric (a["value"]) && ! close (b["value"], (double) a["value"])))
                drift.add (obj ({{"id", a["id"]}, {"name", a["name"]}, {"before", a["value"]}, {"after", b["value"]}}));
        }
        out.setProperty ("attempted", tested);
        out.setProperty ("verified", exact);
        out.setProperty ("verifiedWithoutDisplayChange", sameDisplay);
        out.setProperty ("unchanged", unchanged);
        out.setProperty ("differentReadback", constrained);
        out.setProperty ("unverified", failed);
        out.setProperty ("restored", restored);
        out.setProperty ("reinstantiated", regenerated);
        out.setProperty ("automatableTested", automatableTested);
        out.setProperty ("automatableVerified", automatableExact);
        out.setProperty ("finalDrift", drift);
    }
    out.setProperty ("completed", true);
    return result;
}
}

int wmain (int argc, wchar_t** argv)
{
    ScopedJuceInitialiser_GUI init;
    if (argc != 3 || (String (argv[2]) != "--catalogue" && String (argv[2]) != "--sweep")) return 2;
    const auto result = run (String (argv[1]), String (argv[2]) == "--sweep");
    std::cout << JSON::toString (result, true, 12).toStdString() << std::endl;
    return (bool) result["completed"] ? 0 : 1;
}
