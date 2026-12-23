#include <hermes/CompileJS.h>
#include <hermes/hermes.h>
#include <jsi/instrumentation.h>
#include <jsi/jsi.h>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <memory>
#include <stdexcept>
#include <string>

namespace jsi = facebook::jsi;
using Engine = facebook::hermes::HermesRuntime;
#include "data-bridge.h"
using Flush = const char *(*)(void *, const uint8_t *, size_t);
static thread_local std::string last_error;

template <typename F> static bool checked(F action) noexcept {
  try {
    action();
    return true;
  } catch (const jsi::JSError &e) {
    last_error = e.getMessage() + "\n" + e.getStack();
  } catch (const std::exception &e) {
    last_error = e.what();
  } catch (...) {
    last_error = "Unknown Hermes exception";
  }
  return false;
}

// src/script_cache.rs
extern "C" uint8_t *script_lookup(const char *name, const uint8_t *source, size_t len, uint32_t version, size_t *size);
extern "C" void script_release(uint8_t *bytes, size_t len);
extern "C" void script_store(const char *name, const uint8_t *source, size_t len, uint32_t version);

struct CachedScript : jsi::Buffer {
  uint8_t *bytes;
  size_t len;
  CachedScript(uint8_t *bytes, size_t len) : bytes(bytes), len(len) {}
  ~CachedScript() override { script_release(bytes, len); }
  size_t size() const override { return len; }
  const uint8_t *data() const override { return bytes; }
};

// the options `engine_open` runs sources with
extern "C" bool script_compile(const uint8_t *source, size_t len, const char *name,
                               void (*take)(void *, const uint8_t *, size_t), void *context) noexcept {
  hermes::CompileJSOptions options;
  options.enableES6BlockScoping = true;
  std::string bytecode;
  if (!hermes::compileJS(std::string(reinterpret_cast<const char *>(source), len), name, bytecode, options, nullptr))
    return false;
  take(context, reinterpret_cast<const uint8_t *>(bytecode.data()), bytecode.size());
  return true;
}

extern "C" const char *engine_error() noexcept { return last_error.c_str(); }

extern "C" Engine *engine_open(const uint8_t *bytes, size_t size, const char *source_name, bool self_test,
                               Flush flush, void *context) noexcept {
  std::unique_ptr<Engine> vm;
  if (!checked([&] {
    vm = facebook::hermes::makeHermesRuntime(
        ::hermes::vm::RuntimeConfig::Builder().withMicrotaskQueue(true).withES6BlockScoping(true).build());
    auto &rt = *vm;
    auto install = [&](const char *name, int arity, jsi::HostFunctionType fn) {
      rt.global().setProperty(rt, name, jsi::Function::createFromHostFunction(
          rt, jsi::PropNameID::forAscii(rt, name), arity, std::move(fn)));
    };
    install("hostNow", 0, [](auto &, auto &, auto *, size_t) -> jsi::Value {
      using namespace std::chrono;
      return duration<double, std::milli>(steady_clock::now().time_since_epoch()).count();
    });
    install("hostLog", 1, [](auto &rt, auto &, const auto *args, size_t n) {
      if (n) std::fprintf(stderr, "%s\n", args[0].toString(rt).utf8(rt).c_str());
      return jsi::Value::undefined();
    });
    install("hostEvalScript", 2, [](auto &rt, auto &, const auto *args, size_t n) {
      if (n != 2 || !args[0].isString() || !args[1].isString())
        throw jsi::JSError(rt, "Expected a script name and source text");
      auto name = args[0].getString(rt).utf8(rt);
      auto source = std::make_shared<jsi::StringBuffer>(args[1].getString(rt).utf8(rt));
      static const uint32_t version =
          jsi::castInterface<facebook::hermes::IHermesRootAPI>(facebook::hermes::makeHermesRootAPI())->getBytecodeVersion();
      size_t size = 0;
      if (auto *bytes = script_lookup(name.c_str(), source->data(), source->size(), version, &size)) {
        rt.evaluateJavaScript(std::make_shared<CachedScript>(bytes, size), name);
      } else {
        rt.evaluateJavaScript(source, name);
        script_store(name.c_str(), source->data(), source->size(), version);
      }
      return jsi::Value::undefined();
    });
    install("nativeFlushOps", 1, [flush, context](auto &rt, auto &, const auto *args, size_t n) {
      if (n != 1 || !args[0].isString()) throw jsi::JSError(rt, "Expected a JSON ops buffer");
      auto json = args[0].getString(rt).utf8(rt);
      if (const char *error = flush(context, reinterpret_cast<const uint8_t *>(json.data()), json.size()))
        throw jsi::JSError(rt, error);
      return jsi::Value::undefined();
    });
    install_data_host(rt, install);
    rt.global().setProperty(rt, "__TRAME_SELF_TEST__", self_test);
    auto buffer = std::make_shared<jsi::StringBuffer>(
        std::string(reinterpret_cast<const char *>(bytes), size));
    rt.evaluateJavaScript(std::move(buffer), source_name);
    rt.drainMicrotasks();
  })) return nullptr;
  return vm.release();
}

extern "C" bool engine_turn(Engine *vm, uint64_t node, const char *event,
                            const uint8_t *payload, size_t len, bool fire_timer,
                            double *delay_ms) noexcept {
  return checked([&] {
    auto &rt = *vm;
    auto global = rt.global();
    if (event && std::strcmp(event, "__trameIoEvent") == 0) {
      global.getPropertyAsFunction(rt, event).call(rt, jsi::String::createFromUtf8(rt, payload, len));
    } else if (event) {
      global.getPropertyAsFunction(rt, "dispatchEvent").call(rt, static_cast<double>(node),
          jsi::String::createFromAscii(rt, event), jsi::String::createFromUtf8(rt, payload, len));
    } else if (fire_timer) {
      global.getPropertyAsFunction(rt, "hostFireTimer").call(rt);
    }
    rt.drainMicrotasks();
    *delay_ms = global.getPropertyAsFunction(rt, "hostNextDelay").call(rt).asNumber();
    if (!std::isfinite(*delay_ms) || *delay_ms > 2147483647)
      throw std::runtime_error("Invalid timer delay");
  });
}

// the GC heap's footprint and its live bytes, for TRAME_DESKTOP_TRACE_PERF
extern "C" bool engine_heap(Engine *vm, double *heap, double *live) noexcept {
  return checked([&] {
    auto info = vm->instrumentation().getHeapInfo(false);
    *heap = static_cast<double>(info["hermes_heapSize"]);
    *live = static_cast<double>(info["hermes_allocatedBytes"]);
  });
}

extern "C" void engine_close(Engine *vm) noexcept { delete vm; }

extern "C" bool engine_test_done(Engine *vm, bool *done) noexcept {
  return checked([&] {
    auto flag = vm->global().getProperty(*vm, "__TRAME_SELF_TEST_DONE__");
    *done = flag.isBool() && flag.getBool();
  });
}
