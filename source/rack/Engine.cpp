#include "Engine.h"
#include <pluginterfaces/vst/ivsteditcontroller.h>
#include <atomic>
#include <filesystem>
#include <cstring>
#include <charconv>
#include <cmath>
#include <limits>
#include <optional>
#include <set>
#include <unordered_map>
#include <vector>

namespace
{
using namespace juce;
namespace vst = Steinberg::Vst;
using Param = HostedAudioProcessorParameter;
using Controller = vst::IEditController;
using Info = vst::ParameterInfo;
using Child = AudioPluginInstance;
using Ptr = std::unique_ptr<Child>;

var object (std::initializer_list<std::pair<Identifier, var>> props)
{
    var v (new DynamicObject());
    for (const auto& [key, value] : props)
        v.getDynamicObject()->setProperty (key, value);
    return v;
}

var error (const String& message) { return object ({{"error", message}}); }

bool number (const var& v)
{
    return (v.isInt() || v.isInt64() || v.isDouble()) && std::isfinite ((double) v);
}

bool normal (double d) { return std::isfinite (d) && d >= 0.0 && d <= 1.0; }

int integer (const var& v)
{
    if (! number (v)) return -1;
    const double x = (double) v;
    return x >= 0 && x <= std::numeric_limits<int>::max() && x == std::floor (x) ? (int) x : -1;
}

// This is the portable JUCE VST3 class key within this file. Never select a
// shell's first class implicitly. Reject ambiguous keys even for saved state.
String classKey (const PluginDescription& d)
{
    return String::toHexString (d.uniqueId).paddedLeft ('0', 8);
}

var description (const PluginDescription& d)
{
    return object ({{"classId", classKey (d)}, {"path", d.fileOrIdentifier},
                    {"name", d.name}, {"vendor", d.manufacturerName}, {"version", d.version},
                    {"category", d.category}, {"isInstrument", d.isInstrument}});
}

Controller* controller (Child& plugin)
{
    // Borrowed only on the message thread. The controller may be separate
    // from IComponent, so queryInterface on the processor is insufficient.
    auto* client = plugin.getVST3Client();
    return client ? static_cast<Controller*> (client->rackEditController()) : nullptr;
}

vst::ParamID idOf (Param& p)
{
    return static_cast<vst::ParamID> (p.getParameterID().getLargeIntValue());
}

// JUCE groups the parameters by unit. A JUCE parameter index is not
// necessarily its VST3 controller index.
struct Catalogue
{
    explicit Catalogue (Controller& c) : ctrl (c)
    {
        const int n = c.getParameterCount();
        for (int i = 0; i < n; ++i)
        {
            Info info {};
            if (c.getParameterInfo (i, info) == Steinberg::kResultOk)
            {
                const auto [pos, unique] = byId.emplace (info.id, info.flags);
                if (! unique) pos->second |= Info::kIsReadOnly;
            }
        }
    }

    bool writable (Param& p) const
    {
        const auto i = byId.find (idOf (p));
        return i != byId.end() && (i->second & (Info::kIsReadOnly | Info::kIsHidden)) == 0;
    }

    Controller& ctrl;
    std::unordered_map<vst::ParamID, Steinberg::int32> byId;
};

String display (Param& p, double value)
{
    return normal (value) ? p.getText ((float) value, 256) : String();
}

var readValue (Controller& c, Param& p)
{
    const double actual = c.getParamNormalized (idOf (p));
    return object ({{"value", normal (actual) ? var (actual) : var()}, {"text", display (p, actual)}});
}

var row (Catalogue& cat, Param& p, int i)
{
    auto result = readValue (cat.ctrl, p);
    auto& r = *result.getDynamicObject();
    r.setProperty ("index", i);
    r.setProperty ("id", p.getParameterID());
    r.setProperty ("name", p.getName (256));
    r.setProperty ("unit", p.getLabel());
    r.setProperty ("defaultValue", p.getDefaultValue());
    r.setProperty ("defaultText", display (p, p.getDefaultValue()));
    r.setProperty ("automatable", p.isAutomatable());
    r.setProperty ("writable", cat.writable (p));
    r.setProperty ("steps", p.isDiscrete() ? p.getNumSteps() : 0);
    return result;
}

String compact (String x)
{
    return x.toLowerCase().replaceCharacter (0x2212, '-').removeCharacters (" \r\n\t");
}

// Accept a differing precision or a conventional scale change only if the
// rendered value agrees. Some controllers "parse" arbitrary input as zero.
struct Measurement { double magnitude, resolution; String unit; };
std::optional<Measurement> measurement (const String& input, const String& baseUnit)
{
    auto s = input.trim().replaceCharacter (0x2212, '-');
    if (s.startsWithChar ('+')) s = s.substring (1);
    const auto bytes = s.toStdString();
    const auto* first = bytes.data();
    double d = 0;
    const auto parse = std::from_chars (first, first + bytes.size(), d, std::chars_format::fixed);
    if (parse.ec != std::errc() || ! std::isfinite (d)) return {};
    const auto* end = parse.ptr;
    const auto* point = std::find (first, end, '.');
    const int precision = point == end ? 0 : (int) (end - point - 1);
    auto unit = compact (String::fromUTF8 (end));
    if (unit.isEmpty()) unit = compact (baseUnit);
    double scale = 1.0;
    if (unit == "khz") { scale = 1000; unit = "hz"; }
    else if (unit == "ms") { scale = 0.001; unit = "s"; }
    else if (unit == "sec") unit = "s";
    if (! std::isfinite (d * scale)) return {};
    return Measurement {d * scale, scale * std::pow (10.0, -precision), unit};
}

bool sameText (const String& requested, const String& rendered, const String& unit)
{
    if (compact (requested) == compact (rendered)) return true;
    const auto req = measurement (requested, unit);
    const auto out = measurement (rendered, unit);
    if (! req || ! out || req->unit != out->unit) return false;
    return std::abs (req->magnitude - out->magnitude) <= out->resolution * 0.500001;
}

std::optional<double> parseText (Controller& c, Param& p, const String& input)
{
    const String text = input.trim();
    if (text.isEmpty() || text.length() > 127) return {};
    vst::String128 buf {};
    auto utf16 = text.toUTF16();
    if (utf16.sizeInBytes() > sizeof (buf)) return {};
    std::memcpy (buf, utf16.getAddress(), utf16.sizeInBytes());
    double parsed = -1;
    if (c.getParamValueByString (idOf (p), buf, parsed) == Steinberg::kResultOk
        && normal (parsed) && sameText (text, display (p, parsed), p.getLabel()))
        return parsed;

    // Some switches only expose a formatter. Accept a unique exact label.
    const int steps = p.getNumSteps();
    if (p.isDiscrete() && steps >= 2 && steps <= 1024)
    {
        std::optional<double> found;
        for (int i = 0; i < steps; ++i)
        {
            const double x = (double) i / (steps - 1);
            if (compact (display (p, x)) != compact (text)) continue;
            if (found) return {};
            found = x;
        }
        return found;
    }
    return {};
}

var parameters (Child& plugin, Catalogue& cat, const var& req)
{
    const int count = plugin.getParameters().size();
    const bool single = req.hasProperty ("index");
    const int index = integer (req["index"]);
    const int offset = integer (req.getProperty ("offset", 0));
    const int limit = integer (req.getProperty ("limit", 64));
    if (single && (index < 0 || index >= count)) return error ("Parameter index out of range");
    if (offset < 0 || limit < 1 || limit > 1024) return error ("Use offset >= 0 and limit 1..1024");
    const auto query = req["query"].toString().trim();
    Array<var> rows;
    int matched = 0;
    for (int i = single ? index : 0; i < (single ? index + 1 : count); ++i)
    {
        auto* p = plugin.getHostedParameter (i);
        if (! p) return error ("Missing hosted parameter at index " + String (i));
        if (! single && query.isNotEmpty() && ! p->getName (256).containsIgnoreCase (query)
            && p->getParameterID() != query) continue;
        ++matched;
        if (single || (matched > offset && rows.size() < limit)) rows.add (row (cat, *p, i));
    }
    return object ({{"params", rows}, {"total", count}, {"matched", matched},
                    {"offset", single ? 0 : offset}, {"readback", "VST3 IEditController"}});
}

struct Change
{
    int index;
    Param* param;
    double requested;
    String text;
    var before;
};

var setValues (Child& plugin, Catalogue& cat, const var& req)
{
    auto* changes = req["changes"].getArray();
    if (! changes || changes->isEmpty() || changes->size() > 1024)
        return error ("changes must contain 1..1024 entries");
    std::vector<Change> plan;
    std::set<int> indices;

    // Validate the entire batch before making any write. Set mode/selectors in
    // a separate batch when they change the units or the parameter list.
    for (const auto& change : *changes)
    {
        const int index = integer (change["index"]);
        const auto tag = "Parameter " + String (index) + ": ";
        if (index < 0 || index >= plugin.getParameters().size()) return error ("Parameter index out of range");
        if (! indices.insert (index).second) return error (tag + "duplicate index");
        auto* p = plugin.getHostedParameter (index);
        if (! p || ! cat.writable (*p)) return error (tag + "missing, ambiguous, hidden or read-only");
        if (change.hasProperty ("id") && change["id"].toString() != p->getParameterID())
            return error (tag + "stable parameter ID mismatch");
        if (change.hasProperty ("value") == change.hasProperty ("text"))
            return error (tag + "supply exactly one of value or text");
        String text;
        double requested;
        if (change.hasProperty ("text"))
        {
            if (! change["text"].isString()) return error (tag + "text must be a display string");
            text = change["text"].toString().trim();
            const auto parsed = parseText (cat.ctrl, *p, text);
            if (! parsed) return error (tag + "display text did not round-trip. Use a valid label or normalized value");
            requested = *parsed;
        }
        else
        {
            if (! number (change["value"]) || ! normal ((double) change["value"]))
                return error (tag + "value must be a finite number in [0,1]");
            requested = (double) change["value"];
        }
        auto before = readValue (cat.ctrl, *p);
        if (! number (before["value"])) return error (tag + "current value unavailable");
        plan.push_back ({index, p, requested, text, before});
    }

    for (const auto& change : plan)
    {
        change.param->beginChangeGesture();
        change.param->setValueNotifyingHost ((float) change.requested);
        change.param->endChangeGesture();
    }

    // Read the controller again after the whole batch, including any coupled
    // changes. JUCE's getValue() alone would echo its host-side cache.
    Array<var> receipts;
    bool success = true;
    for (const auto& change : plan)
    {
        auto& p = *change.param;
        auto after = readValue (cat.ctrl, p);
        const bool ok = number (after["value"]) && std::abs ((double) after["value"] - change.requested) <= 1.0e-5
                        && (change.text.isEmpty() || sameText (change.text, after["text"].toString(), p.getLabel()));
        success &= ok;
        receipts.add (object ({{"index", change.index}, {"id", p.getParameterID()}, {"name", p.getName (256)},
                               {"before", change.before}, {"requested", change.requested},
                               {"after", after}, {"verified", ok}}));
    }
    auto out = object ({{"changes", receipts}, {"verified", success}, {"readback", "VST3 IEditController"}});
    if (! success)
        out.getDynamicObject()->setProperty ("error", "The plugin did not confirm every requested value. Check each receipt before retrying");
    return out;
}
} // namespace

namespace
{
namespace fs = std::filesystem;
std::optional<File> trusted (const String& requested)
{
    const fs::path candidate (requested.toWideCharPointer());
    if (! candidate.is_absolute() || candidate.has_root_name() == false
        || candidate.root_name().native().size() != 2) return {};
    std::error_code ec;
    const auto path = fs::canonical (candidate, ec);
    if (ec) return {};
    const File file (String (path.c_str()));
    if (! file.hasFileExtension ("vst3")
        || file.getFullPathName().containsIgnoreCase ("Codex Mix Rack.vst3")) return {};
    for (const auto* root : { R"(C:\Program Files\Common Files\VST3)", R"(D:\A_Mixtool\Plugins)" })
    {
        const File folder (root);
        if (! file.isAChildOf (folder)) continue;
        // The binary inside a VST3 bundle can itself be a link.
        if (file.isDirectory())
        {
            const auto dll = file.getChildFile ("Contents/x86_64-win").getChildFile (file.getFileName());
            const auto real = fs::canonical (fs::path (dll.getFullPathName().toWideCharPointer()), ec);
            if (ec) return {};
            const File binary (String (real.c_str()));
            if (! binary.isAChildOf (file) || binary.getFileName().equalsIgnoreCase ("Codex Mix Rack.vst3"))
                return {};
        }
        return file;
    }
    return {};
}

String configure (Child& child, double rate, int block, int channels, int auxiliary)
{
    auto layout = child.getBusesLayout();
    if (layout.inputBuses.isEmpty() || layout.outputBuses.isEmpty()
        || (channels != 1 && channels != 2)) return "A mono or stereo audio effect is required";
    const auto main = channels == 1 ? AudioChannelSet::mono() : AudioChannelSet::stereo();
    for (auto* group : {&layout.inputBuses, &layout.outputBuses})
        for (int i = 0; i < group->size(); ++i)
            group->getReference (i) = i == 0 ? main : AudioChannelSet::disabled();
    if (auxiliary > 0 && layout.inputBuses.size() > 1)
    {
        auto withKey = layout;
        withKey.inputBuses.getReference (1) = auxiliary == 1 ? AudioChannelSet::mono() : AudioChannelSet::stereo();
        if (child.checkBusesLayoutSupported (withKey)) layout = withKey;
    }
    if (! child.setBusesLayout (layout) || child.getTotalNumInputChannels() != (channels + (layout.inputBuses.size() > 1 ? layout.inputBuses[1].size() : 0))
        || child.getTotalNumOutputChannels() != channels)
        return "Plug-in cannot use the selected bus layout";
    child.setRateAndBufferSizeDetails (rate, block);
    child.prepareToPlay (rate, block);
    return {};
}
}

struct Engine::Impl
{
    VST3PluginFormat format;
    Ptr child;
    PluginDescription desc;
    // Only the audio thread takes the try lock. Main-thread work on a
    // replacement instance never blocks processing of the current child.
    SpinLock gate;
    std::atomic<int> delay {0};
    bool active = false;
    double rate = 48000;
    int block = 1024, channels = 2, aux = 0;
    String fault;
    MemoryBlock offlineState;
    CriticalSection nameLock;
    String publicName;

    void swapIn (Ptr replacement, const PluginDescription& descriptionToUse)
    {
        const bool hasPlugin = replacement != nullptr;
        const int latency = hasPlugin ? replacement->getLatencySamples() : 0;
        {
            SpinLock::ScopedLockType lock (gate);
            child.swap (replacement);
            active = hasPlugin;
            delay.store (latency);
        }
        desc = descriptionToUse;
        offlineState.reset();
        fault.clear();
        const ScopedLock lock (nameLock);
        publicName = hasPlugin ? desc.name : String();
    }

    var status()
    {
        auto result = child ? description (desc) : object ({{"name", ""}});
        auto& o = *result.getDynamicObject();
        o.setProperty ("loaded", child != nullptr);
        o.setProperty ("active", active);
        o.setProperty ("count", child ? child->getParameters().size() : 0);
        o.setProperty ("latency", delay.load());
        o.setProperty ("channels", channels);
        o.setProperty ("sidechainAvailable", child && child->getBusCount(true) > 1);
        o.setProperty ("sidechainChannels", child ? child->getTotalNumInputChannels() - channels : 0);
        o.setProperty ("sampleRate", rate);
        o.setProperty ("hasEditor", child && child->hasEditor());
        if (fault.isNotEmpty()) o.setProperty ("error", fault);
        return result;
    }

    var open (const String& path, const String& key, bool list, const MemoryBlock* state = nullptr)
    {
        const auto file = trusted (path);
        if (! file) return error ("Expected an installed VST3 effect in an allowed directory. Nested Codex Mix Rack instances are disabled");
        OwnedArray<PluginDescription> types;
        format.findAllTypesForFile (types, file->getFullPathName());
        if (types.isEmpty()) return error ("No VST3 classes found in this file");
        Array<var> classes;
        PluginDescription* match = nullptr;
        for (auto* type : types)
        {
            type->fileOrIdentifier = file->getFullPathName();
            if (list) classes.add (description (*type));
            if (key.isEmpty() || classKey (*type) == key)
            {
                if (match && ! list) return error ("Multiple VST3 classes. Select a unique classId from list_classes");
                match = type;
            }
        }
        if (list) return object ({{"classes", classes}, {"count", classes.size()}});
        if (! match) return error ("No matching VST3 classId in this file");
        if (match->isInstrument || match->name.equalsIgnoreCase ("Codex Mix Rack"))
            return error ("Select an effect other than Codex Mix Rack");
        if (child && child->getActiveEditor()) return error ("Close the current effect editor first");

        String reason;
        auto fresh = format.createInstanceFromDescription (*match, rate, block, reason);
        if (! fresh) return error ("VST3 creation failed: " + reason);
        if (! controller (*fresh)) return error ("The VST3 edit controller is unavailable");
        if (fresh->getPluginDescription().uniqueId != match->uniqueId)
            return error ("The instantiated VST3 class does not match the request");
        if (state)
            fresh->setStateInformation (state->getData(), (int) state->getSize());
        if (auto why = configure (*fresh, rate, block, channels, aux); why.isNotEmpty()) return error (why);
        swapIn (std::move (fresh), *match);
        return status();
    }

    var request (const var& req)
    {
        const auto op = req["op"].toString();
        if (op == "status") return status();
        if (op == "list_classes" || op == "load")
            return open (req["path"].toString(), req["classId"].toString(), op == "list_classes");
        if (! child) return error ("Load an effect first");
        auto* c = controller (*child);
        if (! c) return error ("VST3 edit controller is unavailable");
        Catalogue cat (*c);
        if (op == "params") return parameters (*child, cat, req);
        if (op == "set")
        {
            auto r = setValues (*child, cat, req);
            delay.store (child->getLatencySamples());
            return r;
        }
        return error ("Unknown engine operation");
    }

    void stop()
    {
        {
            SpinLock::ScopedLockType lock (gate);
            if (! active) return;
            active = false;
        }
        child->releaseResources();
    }

    void prepare (double sr, int length, int n, int keyChannels)
    {
        if (active && rate == sr && block == length && channels == n && aux == keyChannels) return;
        stop();
        rate = sr;
        block = jmax (1, length);
        channels = n;
        aux = keyChannels;
        if (! child) return;
        fault = configure (*child, rate, block, channels, aux);
        SpinLock::ScopedLockType lock (gate);
        active = fault.isEmpty();
        delay.store (active ? child->getLatencySamples() : 0);
    }

    void save (MemoryBlock& dest)
    {
        if (! child && offlineState.getSize() != 0)
        {
            dest = offlineState; // Preserve unavailable plugins across subsequent DAW saves.
            return;
        }
        XmlElement xml ("CodexMixRackEffect");
        xml.setAttribute ("version", 1);
        if (child)
        {
            MemoryBlock bytes;
            child->getStateInformation (bytes);
            xml.setAttribute ("path", desc.fileOrIdentifier);
            xml.setAttribute ("classId", classKey (desc));
            xml.setAttribute ("name", desc.name);
            xml.setAttribute ("pluginVersion", desc.version);
            xml.addTextElement (bytes.toBase64Encoding());
        }
        AudioProcessor::copyXmlToBinary (xml, dest);
    }

    bool restore (const void* data, int size)
    {
        if (! data || size <= 0 || (child && child->getActiveEditor())) return false;
        const auto xml = AudioProcessor::getXmlFromBinary (data, size);
        if (! xml || ! xml->hasTagName ("CodexMixRackEffect") || xml->getIntAttribute ("version") != 1) return false;
        if (! xml->hasAttribute ("path"))
        {
            swapIn ({}, {});
            return true;
        }
        MemoryBlock bytes;
        if (xml->getStringAttribute ("classId").isEmpty()
            || ! bytes.fromBase64Encoding (xml->getAllSubText()) || bytes.getSize() == 0) return false;
        const auto childXML = AudioProcessor::getXmlFromBinary (bytes.getData(), (int) bytes.getSize());
        if (! childXML || ! childXML->hasTagName ("VST3PluginState")) return false;
        auto result = open (xml->getStringAttribute ("path"), xml->getStringAttribute ("classId"), false, &bytes);
        if (! result.hasProperty ("error")) return true;
        fault = result["error"].toString();
        if (! child) offlineState = MemoryBlock (data, (size_t) size);
        return false;
    }
};

Engine::Engine() : impl (std::make_unique<Impl>()) {}
Engine::~Engine()
{
    if (impl->child)
        MessageManager::callSync ([this] { impl->swapIn ({}, {}); });
}

juce::var Engine::handle (const juce::var& req)
{
    if (! MessageManager::getInstance()->isThisTheMessageThread()) return error ("Engine requests require the message thread");
    try { return impl->request (req); }
    catch (const std::exception& ex) { return error (String ("VST3 exception: ") + ex.what()); }
    catch (...) { return error ("VST3 exception"); }
}

juce::AudioPluginInstance* Engine::plugin() { return impl->child.get(); }
int Engine::latency() { return impl->delay.load(); }
juce::String Engine::name()
{
    const juce::ScopedLock lock (impl->nameLock);
    return impl->publicName;
}

void Engine::prepare (double rate, int block, int channels, int auxiliary)
{
    MessageManager::callSync ([=, this] { impl->prepare (rate, block, channels, auxiliary); });
}
void Engine::release() { MessageManager::callSync ([this] { impl->stop(); }); }
void Engine::save (juce::MemoryBlock& dest)
{
    MessageManager::callSync ([&] { impl->save (dest); });
}
bool Engine::restore (const void* data, int size)
{
    return MessageManager::callSync ([&] { return impl->restore (data, size); }).value_or (false);
}

void Engine::process (juce::AudioBuffer<float>& buffer, juce::MidiBuffer& midi, juce::AudioPlayHead* head)
{
    const juce::SpinLock::ScopedTryLockType lock (impl->gate);
    if (! lock.isLocked() || ! impl->active || buffer.getNumChannels() < impl->channels) return;
    auto& fx = *impl->child;
    const int inputs = fx.getTotalNumInputChannels();
    if (inputs > buffer.getNumChannels()) return;
    fx.setPlayHead (head);
    if (buffer.getNumSamples() <= impl->block && buffer.getNumChannels() == inputs)
        fx.processBlock (buffer, midi);
    else
    {
        // Offline hosts occasionally deliver larger blocks than advertised.
        // Audio-only effects use the existing channel memory without copying.
        for (int pos = 0; pos < buffer.getNumSamples(); pos += impl->block)
        {
            juce::AudioBuffer<float> slice (buffer.getArrayOfWritePointers(), inputs, pos,
                                            juce::jmin (impl->block, buffer.getNumSamples() - pos));
            juce::MidiBuffer noEvents;
            fx.processBlock (slice, noEvents);
        }
    }
    fx.setPlayHead (nullptr);
    impl->delay.store (fx.getLatencySamples());
}

