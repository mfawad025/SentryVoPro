"""
Original soundtrack for video 7, "Find copies daily. Takedowns, filed for you."
(30 s brand film, 100 BPM). Piano under the opening statement, a tense pulse
while the copies appear, radar pings as each is found, then the beat drops
and turns major as the copies come down. Hits follow promo7.html.
Usage: python3 make_music7.py out.wav
"""
import sys

from synth import Mix, note

m = Mix(30.0, seed=7)
BEAT = 60 / 100
BAR = BEAT * 4

ORDER = [4, 0, 7, 2, 5, 8, 1, 6, 3]
POPS = sorted(4.6 + k * 0.32 for k in range(9))
FOUND = sorted(9.4 + k * 0.28 for k in range(9))
REMOVED = sorted(12.9 + k * 0.3 for k in range(7))

# 0-3.6 s: statement
m.add(m.sub(note(-38), 4.0), 0.0, 0.5)
m.add(m.pad([note(x) for x in (-14, -10, -7)], 4.0, 0.15, attack=1.2), 0.0, 0.35)
m.add(m.riser(1.1), 0.1, 0.2)
m.add(m.piano(note(-2)), 1.2, 0.45)
m.add(m.piano(note(-7), 1.2), 1.2, 0.25)
m.add(m.piano(note(3)), 2.0, 0.45)
m.add(m.piano(note(-2), 1.2), 2.0, 0.25)
m.add(m.riser(0.8), 2.8, 0.35)

# 3.6-12.6 s: tension (minor), copies appear then get found
DARK = [(-31, [-7, -4, 0]), (-35, [-11, -7, -4]), (-28, [-4, 0, 3]), (-33, [-9, -5, -2])]
bar, k = 3.6, 0
while bar < 12.6:
    root, tones = DARK[k % 4]
    m.add(m.pad([note(x) for x in tones], BAR + 0.4, 0.2), bar, 0.4, pan=-0.15)
    s = bar
    while s < bar + BAR - 1e-6 and s < 12.6:
        m.add(m.bass(note(root), BEAT / 2 * 0.9), s, 0.4 if int((s - bar) / (BEAT / 2)) % 2 == 0 else 0.25)
        s += BEAT / 2
    bar += BAR
    k += 1
for i, t in enumerate(POPS):
    m.add(m.tick(), t, 0.5, pan=-0.4 + 0.09 * i)
for i, t in enumerate(FOUND):
    m.add(m.ping(1760 if i % 2 else 1568), t, 0.22, pan=0.3 - 0.07 * i)

# 11.9-25.4 s: notices go out, beat drops, major
m.add(m.whoosh(0.6), 11.8, 0.35)
m.add(m.impact(), 12.6, 0.5)
BRIGHT = [(-29, [-5, -1, 2]), (-36, [-12, -8, -5]), (-31, [-7, -3, 0]), (-34, [-10, -6, -3])]
bar, k = 12.6, 0
while bar < 25.4:
    root, tones = BRIGHT[k % 4]
    m.add(m.pad([note(x) for x in tones], BAR + 0.4, 0.35), bar, 0.34, pan=0.15)
    s = bar
    while s < bar + BAR - 1e-6 and s < 25.4:
        m.add(m.bass(note(root), BEAT * 0.45), s, 0.42)
        m.add(m.bass(note(root), BEAT * 0.3), s + BEAT * 0.75, 0.22)
        s += BEAT
    bar += BAR
    k += 1
beat, i = 12.6, 0
while beat < 25.4:
    m.add(m.kick(), beat, 0.85)
    m.add(m.hat(), beat + BEAT / 2, 0.4, pan=0.3)
    if i % 2:
        m.add(m.snare(), beat, 0.36, pan=-0.1)
    beat += BEAT
    i += 1
for i, t in enumerate(REMOVED):
    m.add(m.bell(note(15 + [0, 4, 7, 12][i % 4])), t, 0.16, pan=-0.3 + 0.09 * i)
for t in (16.4, 17.2, 18.0, 18.8, 22.3, 22.8, 23.3):            # service cards, plans
    m.add(m.whoosh(0.5), t - 0.1, 0.26)
    m.add(m.pluck(note(19)), t + 0.15, 0.12)

# 25.6-30 s: end card
m.add(m.riser(0.8), 24.8, 0.45)
m.add(m.impact(), 25.6, 0.85)
for n in (-5, -1, 2, 7):
    m.add(m.pad([note(n)], 4.4, 0.4), 25.6, 0.25)
m.add(m.sub(note(-29), 4.4), 25.6, 0.4)
m.add(m.bell(note(14)), 26.0, 0.22, pan=0.2)
m.add(m.bell(note(19)), 26.9, 0.2, pan=-0.2)
m.add(m.bell(note(26)), 27.3, 0.16)

m.write(sys.argv[1] if len(sys.argv) > 1 else 'sentryvo-demo7-music.wav')
