import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { Icon } from '../shared/icon';
import { initials } from '../shared/user-menu';
import { VideoTrackView } from './video-track';
import type { ParticipantView } from './room.service';

@Component({
  selector: 'app-participant-tile',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, VideoTrackView],
  host: { '[class.speaking]': 'p().isSpeaking', '[class.agent]': 'p().isAgent' },
  template: `
    @if (p().camera; as cam) {
      <app-video-track [track]="cam" [mirror]="p().isLocal" />
    } @else if (p().isAgent) {
      <div class="center">
        <div class="ai-orb" [class.talking]="p().isSpeaking">
          <span></span><span></span><span></span>
        </div>
      </div>
    } @else {
      <div class="center">
        <div class="avatar" [style.background]="color()">{{ initials() }}</div>
      </div>
    }

    @if (p().handRaised) {
      <div class="hand" title="Hand raised" aria-label="Hand raised">✋</div>
    }

    <div class="label">
      @if (p().sharedDevice) {
        <app-icon name="users" [size]="14" class="private-icon" title="Several people on this device" />
      }
      @if (p().cameraAi && !p().isAgent) {
        <app-icon name="eye" [size]="14" class="private-icon" title="The AI may look at this camera" />
      }
      @if (!p().transcribed && !p().isAgent) {
        <app-icon name="eye-off" [size]="14" class="private-icon" title="Not transcribed by the AI" />
      }
      @if (!p().micOn && !p().isAgent) {
        <app-icon name="mic-off" [size]="14" class="muted-icon" />
      }
      <span class="name">{{ p().name }}{{ p().isLocal ? ' (You)' : '' }}</span>
      @if (p().isAgent) { <span class="tag ai">AI</span> }
      @if (p().role === 'host') { <span class="tag">Host</span> }
    </div>
  `,
  styles: `
    :host {
      position: relative; display: block; overflow: hidden; min-height: 0;
      border-radius: 18px; background: radial-gradient(120% 90% at 50% 0%, rgba(255, 255, 255, 0.06), transparent 60%), rgba(14, 17, 21, 0.82);
      border: 1px solid rgba(255, 255, 255, 0.08);
      box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.07), 0 18px 48px -20px rgba(0, 0, 0, 0.9);
      transition: box-shadow 0.35s var(--ease-out), border-color 0.35s var(--ease-out);
    }
    :host(.speaking) {
      border-color: rgba(61, 242, 177, 0.85);
      box-shadow: inset 0 0 0 1px rgba(61, 242, 177, 0.6), 0 0 0 3px rgba(61, 242, 177, 0.16), 0 0 40px -8px rgba(61, 242, 177, 0.55);
    }
    .center { position: absolute; inset: 0; display: grid; place-items: center; }
    .avatar {
      width: clamp(56px, 22%, 112px); aspect-ratio: 1; border-radius: 50%;
      display: grid; place-items: center; color: #0d1117; font-weight: 600;
      font-size: clamp(18px, 3vw, 36px);
    }
    .label {
      position: absolute; left: 10px; bottom: 10px; max-width: calc(100% - 20px);
      display: flex; align-items: center; gap: 6px; padding: 5px 10px; border-radius: 10px; font-size: 13px;
      background: rgba(10, 12, 16, 0.5); border: 1px solid rgba(255, 255, 255, 0.08);
      backdrop-filter: blur(14px) saturate(160%); -webkit-backdrop-filter: blur(14px) saturate(160%);
    }
    .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .muted-icon { color: var(--danger); }
    .private-icon { color: var(--text-muted); }
    .hand {
      position: absolute; top: 10px; left: 10px; z-index: 2; padding: 4px 8px; font-size: 20px;
      background: #ffb020; border-radius: 10px; animation: wave 1s ease-in-out 2; box-shadow: 0 6px 18px -6px rgba(255, 176, 32, 0.7);
    }
    @keyframes wave { 50% { transform: rotate(-12deg); } }
    .tag { flex: none; padding: 0 6px; border: 1px solid rgba(255, 255, 255, 0.25); border-radius: 6px; font-size: 10.5px; line-height: 16px; }
    .tag.ai { border-color: var(--brand); color: var(--brand); }

    /*
     * AI participant: the logo's green circle as a liquid glass sphere (specular highlight, Fresnel rim, a slow
     * internal sheen) with the three bars; while it talks the sphere breathes and its outline goes fluid.
     */
    .ai-orb {
      position: relative; width: clamp(64px, 24%, 120px); aspect-ratio: 1; border-radius: 50%; overflow: hidden;
      display: flex; align-items: center; justify-content: center; gap: 9%;
      background:
        radial-gradient(60% 50% at 32% 24%, rgba(255, 255, 255, 0.75), rgba(255, 255, 255, 0) 60%),
        radial-gradient(90% 90% at 50% 60%, #6bf7c6, var(--brand) 55%, #12a877 100%);
      box-shadow: inset 0 -8px 18px rgba(4, 60, 40, 0.45), inset 0 0 0 1.5px rgba(255, 255, 255, 0.35),
        0 0 0 0 rgba(61, 242, 177, 0.35), 0 16px 48px -10px rgba(61, 242, 177, 0.55);
      &::before {
        content: ''; position: absolute; inset: -30%;
        background: conic-gradient(from 0deg, transparent 0 25%, rgba(255, 255, 255, 0.28) 32%, transparent 40% 70%, rgba(15, 120, 163, 0.3) 80%, transparent 90%);
        animation: sheen 9s linear infinite; mix-blend-mode: soft-light;
      }
      span { position: relative; width: 9%; border-radius: 99px; background: var(--brand-ink); height: 28%; }
      span:nth-child(2) { height: 50%; }
    }
    .ai-orb.talking {
      animation: halo 1.4s ease-out infinite, blob 3.2s ease-in-out infinite;
      span { animation: bar 0.9s ease-in-out infinite; }
      span:nth-child(2) { animation-delay: -0.3s; }
      span:nth-child(3) { animation-delay: -0.6s; }
    }
    @keyframes bar { 0%, 100% { height: 22%; } 50% { height: 56%; } }
    @keyframes halo {
      to { box-shadow: inset 0 -8px 18px rgba(4, 60, 40, 0.45), inset 0 0 0 1.5px rgba(255, 255, 255, 0.35), 0 0 0 22px rgba(61, 242, 177, 0), 0 16px 48px -10px rgba(61, 242, 177, 0.55); }
    }
    @keyframes blob {
      0%, 100% { border-radius: 50%; scale: 1; }
      33% { border-radius: 54% 46% 52% 48% / 47% 55% 45% 53%; scale: 1.04; }
      66% { border-radius: 47% 53% 46% 54% / 54% 46% 54% 46%; scale: 0.98; }
    }
    @keyframes sheen { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) {
      .ai-orb::before, .ai-orb.talking, .ai-orb.talking span { animation: none; }
    }
  `,
})
export class ParticipantTile {
  readonly p = input.required<ParticipantView>();

  protected readonly initials = computed(() => initials(this.p().name));
  /** Stable pastel per identity so people are easy to tell apart. */
  protected readonly color = computed(() => {
    let h = 0;
    for (const c of this.p().identity) h = (h * 31 + c.charCodeAt(0)) % 360;
    return `hsl(${h} 60% 72%)`;
  });
}
