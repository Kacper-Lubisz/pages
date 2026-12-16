# Finds frames that jump away and come back within a second (a zoom or flash), which a screen change never does.
# usage: python3 find-glitches.py <video.webm>   (exits 1 when it finds a glitch)
import subprocess, sys

W, H, FPS = 36, 78, 25
raw = subprocess.run(["ffmpeg", "-v", "error", "-i", sys.argv[1], "-vf", f"fps={FPS},scale={W}:{H},format=gray", "-f", "rawvideo", "-"], capture_output=True, check=True).stdout
size = W * H
frames = [raw[i:i + size] for i in range(0, len(raw) - size + 1, size)]

def diff(a, b):
    return sum(abs(x - y) for x, y in zip(a, b)) / size

blips = []
i = 1
while i < len(frames) - 1:
    jump = diff(frames[i - 1], frames[i])
    if jump > 12:
        for k in range(i + 1, min(i + FPS, len(frames))):
            if diff(frames[i - 1], frames[k]) < jump / 4:
                blips.append((round((i) / FPS, 2), round((k - i) / FPS, 2), round(jump, 1)))
                i = k
                break
    i += 1
GLITCH = 40  # a dropdown opening and closing jumps by up to ~35; a screenshot zoom by 50 or more
for at, lasted, jump in blips:
    print(f"{'GLITCH' if jump > GLITCH else 'blip'} at {at}s for {lasted}s (jump {jump})")
glitches = sum(jump > GLITCH for _, _, jump in blips)
print(f"{glitches} glitches, {len(blips)} blips in {len(frames) / FPS:.1f}s")

sys.exit(1 if glitches else 0)
