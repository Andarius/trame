#pragma once

#include <cstdlib>
#include <cstdint>
#include <cstring>
#include <utility>

extern "C" const char *data_command(const char *);
extern "C" const char *data_url(const char *);
extern "C" const char *data_base();
extern "C" const char *data_preferences();
extern "C" const char *data_save_preferences(const char *);
extern "C" const char *terminal_preferences();
extern "C" const char *force_ticks(double *, size_t, double *, size_t);

template <typename Install>
static void install_data_host(Engine &rt, Install &install) {
  const auto *screen = std::getenv("TRAME_DESKTOP_SCREEN");
  rt.global().setProperty(rt, "__trameTrace", std::getenv("TRAME_DESKTOP_TRACE_COMMITS") != nullptr);
  rt.global().setProperty(rt, "__trameBaseURL", jsi::String::createFromUtf8(rt, data_base()));
  rt.global().setProperty(rt, "__trameScreen", jsi::String::createFromUtf8(rt, screen ? screen : "board"));
  rt.global().setProperty(rt, "__tramePreferences", jsi::String::createFromUtf8(rt, data_preferences()));
  install("__trameSavePreferences", 1, [](auto &rt, auto &, const auto *args, size_t n) {
    if (n != 1 || !args[0].isString()) throw jsi::JSError(rt, "Expected serialized preferences");
    if (auto error = data_save_preferences(args[0].getString(rt).utf8(rt).c_str()))
      throw jsi::JSError(rt, error);
    return jsi::Value::undefined();
  });
  rt.global().setProperty(rt, "__trameTermStorageJSON", jsi::String::createFromUtf8(rt, terminal_preferences()));
  install("__trameIo", 1, [](auto &rt, auto &, const auto *args, size_t n) {
    if (n != 1 || !args[0].isString()) throw jsi::JSError(rt, "Expected an I/O command");
    if (auto error = data_command(args[0].getString(rt).utf8(rt).c_str()))
      throw jsi::JSError(rt, error);
    return jsi::Value::undefined();
  });
  // d3-force ticks over two Float64Array buffers (src/force.rs), written in place
  install("__trameForceTicks", 2, [](auto &rt, auto &, const auto *args, size_t n) {
    auto buffer = [&](size_t i) {
      if (i >= n || !args[i].isObject() || !args[i].getObject(rt).isArrayBuffer(rt))
        throw jsi::JSError(rt, "Expected two ArrayBuffers");
      auto data = args[i].getObject(rt).getArrayBuffer(rt);
      auto *bytes = data.data(rt);
      if (reinterpret_cast<uintptr_t>(bytes) % alignof(double) != 0 || data.size(rt) % sizeof(double) != 0)
        throw jsi::JSError(rt, "Force buffers must hold whole, aligned doubles");
      return std::pair{reinterpret_cast<double *>(bytes), data.size(rt) / sizeof(double)};
    };
    auto [state, state_len] = buffer(0);
    auto [params, params_len] = buffer(1);
    if (auto error = force_ticks(state, state_len, params, params_len)) throw jsi::JSError(rt, error);
    return jsi::Value::undefined();
  });
  install("__trameParseURL", 1, [](auto &rt, auto &, const auto *args, size_t n) -> jsi::Value {
    if (n != 1 || !args[0].isString()) return jsi::Value::null();
    if (auto result = data_url(args[0].getString(rt).utf8(rt).c_str()))
      return jsi::String::createFromUtf8(rt, result);
    return jsi::Value::null();
  });
}
