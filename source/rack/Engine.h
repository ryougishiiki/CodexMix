#pragma once
#include <juce_audio_processors/juce_audio_processors.h>
#include <memory>

class Engine final
{
public:
    Engine();
    ~Engine();
    Engine (const Engine&) = delete;
    Engine& operator= (const Engine&) = delete;

    // Message-thread operations. Close the active child editor before changing instances.
    juce::var handle (const juce::var& request);
    juce::AudioPluginInstance* plugin();
    juce::String name();

    void prepare (double sampleRate, int blockSize, int channels, int auxiliary = 0);
    void release();
    void process (juce::AudioBuffer<float>&, juce::MidiBuffer&, juce::AudioPlayHead*);
    void save (juce::MemoryBlock&);
    bool restore (const void*, int);
    int latency();

private:
    struct Impl;
    std::unique_ptr<Impl> impl;
};
