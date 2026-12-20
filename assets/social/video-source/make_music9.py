"""
Original soundtrack for video 9, "How SentryVo works" (42 s explainer,
104 BPM, calm and steady). A light groove under the seven steps, a whoosh as
each step comes in, soft plucks as items appear and bells as copies are
removed. Hits follow promo9.html. Usage: python3 make_music9.py out.wav
"""
import sys

from synth import Mix, note

m = Mix(42.0, seed=9)
BEAT = 60 / 104
BAR = BEAT * 4
STEPS = [3.2, 8, 13, 18, 23, 28, 33]
ITEMS = [4.8, 5.2, 5.7, 6.1, 6.6, 9.2, 9.6, 10.0, 10.4, 10.8, 11.2, 14.1, 14.5, 14.9, 15.3,
         19.1, 20.2, 20.8, 21.2, 21.6, 22.0, 29.1, 29.5, 29.9, 30.3, 30.9, 33.8, 34.0, 34.2, 34.8]
REMOVED = [24.9, 25.5, 26.1, 26.7, 31.5]

# intro
m.add(m.pad([note(x) for x in (-14, -10, -7)], 3.4, 0.2, attack=1.0), 0.0, 0.35)
m.add(m.sub(note(-38), 3.4), 0.0, 0.4)
m.add(m.piano(note(-2)), 0.7, 0.4)
m.add(m.piano(note(5)), 1.3, 0.35)
m.add(m.riser(1.0), 2.2, 0.3)

# steps: warm major loop
CH = [(-29, [-5, -1, 2]), (-34, [-10, -6, -3]), (-36, [-12, -8, -5]), (-31, [-7, -3, 0])]
bar, k = 3.2, 0
while bar < 37.6:
    root, tones = CH[k % 4]
    m.add(m.pad([note(x) for x in tones], BAR + 0.4, 0.3), bar, 0.3, pan=0.1)
    s = bar
    while s < bar + BAR - 1e-6 and s < 37.6:
        m.add(m.bass(note(root), BEAT * 0.45), s, 0.36)
        s += BEAT
    bar += BAR
    k += 1
beat, i = 3.2, 0
while beat < 37.6:
    m.add(m.kick(), beat, 0.6 if i % 2 == 0 else 0.45)
    m.add(m.hat(), beat + BEAT / 2, 0.3, pan=0.3)
    if i % 2:
        m.add(m.snare(), beat, 0.24, pan=-0.1)
    beat += BEAT
    i += 1
for t in STEPS:
    m.add(m.whoosh(0.55), t - 0.15, 0.3)
    m.add(m.bell(note(19)), t + 0.25, 0.12)
for i, t in enumerate(ITEMS):
    m.add(m.pluck(note([12, 14, 16, 19][i % 4])), t, 0.11, pan=-0.3 + 0.02 * i)
for i, t in enumerate(REMOVED):
    m.add(m.bell(note(15 + [0, 4, 7, 12][i % 4])), t, 0.16, pan=-0.2 + 0.1 * i)

# end card
m.add(m.riser(0.8), 36.8, 0.4)
m.add(m.impact(), 37.6, 0.7)
for n in (-5, -1, 2, 7):
    m.add(m.pad([note(n)], 4.4, 0.4), 37.6, 0.22)
m.add(m.sub(note(-29), 4.4), 37.6, 0.35)
m.add(m.bell(note(14)), 38.0, 0.2, pan=0.2)
m.add(m.bell(note(19)), 38.9, 0.18, pan=-0.2)

m.write(sys.argv[1] if len(sys.argv) > 1 else 'sentryvo-demo9-music.wav')
