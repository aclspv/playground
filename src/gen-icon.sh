#!/bin/sh
#
# gen-icon.sh - regenerate the site icons from the aclspv logo example.
#
# The logo is the `rsc/example/vk/logo.c` fragment shader from
# aclspv::essential. This script builds the host `raw-logo` example (Vulkan,
# offscreen) against the host build of essential, renders it to a 512x512
# RGBA image, and converts that to the favicon sizes in src/.
#
# It is a one-off asset step (the outputs are committed); it needs a host
# Vulkan driver and the host essential build.
#
set -eu

here=$(cd "$(dirname "$0")" && pwd)
ess=${ACLSPV_SRC:-"$here/../../essential"}
build="$ess/build"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

if [ ! -f "$build/libaclspv-essential.so" ]; then
	echo "host essential build missing: build $ess first (cmake -S $ess -B $build && cmake --build $build)" >&2
	exit 1
fi

# host raw-logo example against the host essential library
cc -O2 "$ess/example/vk/raw-logo.c" \
	-D__ACLSPV_RSC_DIR="\"$ess/rsc\"" \
	-D__ACLSPV_BUILD_DIR="\"$build\"" \
	-I"$ess/inc" \
	-I"$ess/.submod/KhronosGroup/SPIRV-Headers/include" \
	-I"$ess/.submod/ae2f/Core/inc" \
	-I"$build/.submod/ae2f/Core/inc" \
	-I"$ess/.submod/ae2f/Pat/inc" \
	-I"$build/3rdinc" \
	-L"$build" -Wl,-rpath,"$build" \
	"$build/libaclspv-essential.so" /usr/lib/libclang.so -lvulkan \
	-o "$tmp/raw-logo"

PATH_LOGO_SPV="$tmp/logo.spv" "$tmp/raw-logo" "$tmp/logo-512.rgba" 512 512 >/dev/null 2>&1

python3 - "$tmp/logo-512.rgba" "$here" <<'EOF'
import sys
from PIL import Image
data = open(sys.argv[1], 'rb').read()
out = sys.argv[2]
im = Image.frombytes('RGBA', (512, 512), data).convert('RGBA')
im.resize((32, 32), Image.LANCZOS).save(out + '/favicon-32.png')
im.resize((192, 192), Image.LANCZOS).save(out + '/favicon-192.png')
im.resize((512, 512), Image.LANCZOS).save(out + '/favicon-512.png')
im.resize((180, 180), Image.LANCZOS).save(out + '/apple-touch-icon.png')
im.save(out + '/favicon.ico', format='ICO',
    sizes=[(16, 16), (32, 32), (48, 48), (64, 64)])
print("wrote favicon.ico, favicon-32/192/512.png, apple-touch-icon.png")
EOF
