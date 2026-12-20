cmake_minimum_required(VERSION 3.22)
project(CodexMix VERSION 1.0.0 LANGUAGES C CXX)
set(CMAKE_CXX_STANDARD 20)
set(JUCE_BUILD_EXTRAS OFF)
set(JUCE_BUILD_EXAMPLES OFF)
add_subdirectory(../JUCE juce)
juce_add_plugin(MixRack
    COMPANY_NAME "CodexMix"
    BUNDLE_ID "local.codexmix.rack"
    PLUGIN_MANUFACTURER_CODE Cmix
    PLUGIN_CODE Cmrk
    FORMATS VST3
    PRODUCT_NAME "Codex Mix Rack"
    NEEDS_WEB_BROWSER FALSE NEEDS_CURL FALSE
    COPY_PLUGIN_AFTER_BUILD FALSE
    VST3_CATEGORIES Fx Tools)
target_sources(MixRack PRIVATE Rack.cpp Engine.cpp)
target_compile_definitions(MixRack PUBLIC JUCE_WEB_BROWSER=0 JUCE_USE_CURL=0 JUCE_PLUGINHOST_VST3=1 RACK_CONTROLLER_ACCESS=1 JUCE_VST3_CAN_REPLACE_VST2=0 JUCE_MODAL_LOOPS_PERMITTED=1)
target_link_libraries(MixRack PRIVATE juce::juce_audio_processors juce::juce_audio_formats PUBLIC juce::juce_recommended_config_flags)
if(MSVC)
  target_compile_options(MixRack PRIVATE /bigobj /utf-8 /O1)
endif()

add_executable(RackProbe Probe.cpp)
target_link_libraries(RackProbe PRIVATE MixRack)
target_include_directories(RackProbe PRIVATE ../JUCE/modules)
target_compile_definitions(RackProbe PRIVATE JUCE_GLOBAL_MODULE_SETTINGS_INCLUDED=1)
target_compile_options(RackProbe PRIVATE /utf-8 /bigobj)

add_executable(RackSweep Sweep.cpp)
target_link_libraries(RackSweep PRIVATE MixRack)
target_include_directories(RackSweep PRIVATE ../JUCE/modules)
target_compile_definitions(RackSweep PRIVATE JUCE_GLOBAL_MODULE_SETTINGS_INCLUDED=1)
target_compile_options(RackSweep PRIVATE /utf-8 /bigobj)
