// Compatibility shims for loading Tencent's QQNT wrapper.node inside plain Node.js.
#include <dlfcn.h>
#include <cstdio>
#include <cstdlib>

extern "C" void qq_magic_napi_register(const void* mod) {
  using RegisterFn = void (*)(const void*);
  auto fn = reinterpret_cast<RegisterFn>(dlsym(RTLD_DEFAULT, "napi_module_register"));
  if (!fn) {
    std::fprintf(stderr, "[qq-compat] napi_module_register not found\n");
    std::abort();
  }
  fn(mod);
}

namespace v8 { class Isolate; }
namespace node {
bool IsEnvironmentStopping(v8::Isolate*) { return false; }
}
