/* Private M9 GPUI process, one Vulkan device. Forward calls to the system loader. */
#include <dlfcn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <vulkan/vulkan.h>

static PFN_vkGetInstanceProcAddr instance_proc;
static PFN_vkGetDeviceProcAddr device_proc;
static PFN_vkCreateSwapchainKHR create_swapchain;
static PFN_vkQueuePresentKHR queue_present;
static PFN_vkAcquireNextImageKHR acquire_image;
static PFN_vkCmdDraw cmd_draw;
static PFN_vkQueueSubmit queue_submit;
static unsigned draws;
static int first_frame_submitted;
static const char *fault_trigger;
static int first_present = 1;
static int trace_startup;
static int first_acquire = 1;

static long long monotonic_us(void) {
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    return now.tv_sec * 1000000LL + now.tv_nsec / 1000;
}

static VkResult create(VkDevice device, const VkSwapchainCreateInfoKHR *info,
                       const VkAllocationCallbacks *allocator, VkSwapchainKHR *swapchain) {
    VkResult result = create_swapchain(device, info, allocator, swapchain);
    if (result == VK_SUCCESS)
        fprintf(stderr, "M9_SWAPCHAIN %lld %d\n", monotonic_us(), info->presentMode);
    return result;
}

static VkResult present(VkQueue queue, const VkPresentInfoKHR *info) {
    if (trace_startup && first_present)
        fprintf(stderr, "M9_PRESENT_BEGIN %lld\n", monotonic_us());
    VkResult result = queue_present(queue, info);
    if (first_present && (result == VK_SUCCESS || result == VK_SUBOPTIMAL_KHR)) {
        first_present = 0;
        fprintf(stderr, "M9_FIRST_PRESENT %lld\n", monotonic_us());
    }
    return result;
}

static VkResult acquire(VkDevice device, VkSwapchainKHR swapchain, uint64_t timeout,
                        VkSemaphore semaphore, VkFence fence, uint32_t *index) {
    if (fault_trigger && unlink(fault_trigger) == 0) {
        fprintf(stderr, "M9_ACQUIRE_OUT_OF_DATE %lld\n", monotonic_us());
        return VK_ERROR_OUT_OF_DATE_KHR;
    }
    if (trace_startup && first_acquire) {
        first_acquire = 0;
        fprintf(stderr, "M9_ACQUIRE_BEGIN %lld\n", monotonic_us());
        VkResult result = acquire_image(device, swapchain, timeout, semaphore, fence, index);
        fprintf(stderr, "M9_ACQUIRE_END %lld\n", monotonic_us());
        return result;
    }
    return acquire_image(device, swapchain, timeout, semaphore, fence, index);
}

static void draw(VkCommandBuffer command, uint32_t vertices, uint32_t instances,
                 uint32_t first_vertex, uint32_t first_instance) {
    if (first_present)
        draws++;
    cmd_draw(command, vertices, instances, first_vertex, first_instance);
}

static VkResult submit(VkQueue queue, uint32_t count, const VkSubmitInfo *info, VkFence fence) {
    if (!first_acquire && !first_frame_submitted) {
        first_frame_submitted = 1;
        fprintf(stderr, "M9_SUBMIT_BEGIN %lld %u\n", monotonic_us(), draws);
        VkResult result = queue_submit(queue, count, info, fence);
        fprintf(stderr, "M9_SUBMIT_END %lld\n", monotonic_us());
        return result;
    }
    return queue_submit(queue, count, info, fence);
}

static PFN_vkVoidFunction device_lookup(VkDevice device, const char *name) {
    PFN_vkVoidFunction address = device_proc(device, name);
    if (address && trace_startup && !strcmp(name, "vkCmdDraw")) {
        cmd_draw = (PFN_vkCmdDraw)address;
        return (PFN_vkVoidFunction)draw;
    }
    if (address && trace_startup && !strcmp(name, "vkQueueSubmit")) {
        queue_submit = (PFN_vkQueueSubmit)address;
        return (PFN_vkVoidFunction)submit;
    }
    if (address && !strcmp(name, "vkCreateSwapchainKHR")) {
        create_swapchain = (PFN_vkCreateSwapchainKHR)address;
        return (PFN_vkVoidFunction)create;
    }
    if (address && !strcmp(name, "vkQueuePresentKHR")) {
        queue_present = (PFN_vkQueuePresentKHR)address;
        return (PFN_vkVoidFunction)present;
    }
    if (address && (fault_trigger || trace_startup) && !strcmp(name, "vkAcquireNextImageKHR")) {
        acquire_image = (PFN_vkAcquireNextImageKHR)address;
        return (PFN_vkVoidFunction)acquire;
    }
    return address;
}

VKAPI_ATTR PFN_vkVoidFunction VKAPI_CALL vkGetInstanceProcAddr(VkInstance instance, const char *name) {
    if (!instance_proc) {
        void *loader = dlopen(SYSTEM_VULKAN, RTLD_NOW | RTLD_LOCAL);
        if (!loader || !(instance_proc = (PFN_vkGetInstanceProcAddr)dlsym(loader, "vkGetInstanceProcAddr"))) {
            fprintf(stderr, "M9 could not resolve the system Vulkan loader\n");
            abort();
        }
        trace_startup = getenv("PERF_WSI_STARTUP_TRACE") != NULL;
        fault_trigger = getenv("PERF_WSI_FAULT_TRIGGER");
    }
    PFN_vkVoidFunction address = instance_proc(instance, name);
    if (address && !strcmp(name, "vkGetDeviceProcAddr")) {
        device_proc = (PFN_vkGetDeviceProcAddr)address;
        return (PFN_vkVoidFunction)device_lookup;
    }
    return address;
}
