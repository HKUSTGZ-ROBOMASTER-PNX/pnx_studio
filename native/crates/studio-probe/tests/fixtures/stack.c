__attribute__((section(".leaf"), noinline)) int rotate(int value) {
    return (value << 1) + 1;
}
int main(void) {
    return rotate(21);
}

// Rebuild the tiny ARMv7E-M fixture from this directory using clang + ld.lld.
// clang --target=arm-none-eabi -mcpu=cortex-m7 -mthumb -gdwarf-4 -g -Og \
//   -fno-optimize-sibling-calls -fdebug-compilation-dir=. -nostdlib -fuse-ld=lld \
//   -Wl,--nmagic,--section-start=.leaf=0x08000000,-Ttext=0x08000100,-e,main stack.c -o stack.elf
