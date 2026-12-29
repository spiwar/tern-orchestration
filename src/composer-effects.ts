export const composerEffectsCss=`
[data-role="omp.composer.line"]:not([data-id^="orch."]) > .sf-editor {
  & .sf-t-warning.sf-fx-shimmer {
    --orch-static: var(--warn-ink);
    color: transparent;
    background-image: linear-gradient(0deg,
      light-dark(#846000, #ffe283) 15%, light-dark(#984800, #ff9238) 42%,
      light-dark(#ad2912, #ff5940) 72%);
    background-size: 100% 100%;
    animation: orch-coals 2.5s ease-in-out infinite;
  }
  & .sf-t-success.sf-fx-shimmer {
    --orch-static: light-dark(#386900, #90df55);
    color: transparent;
    background-image: linear-gradient(100deg,
      light-dark(#236b27, #73d862) 24%, light-dark(#756100, #fcffac) 28%,
      light-dark(#236b27, #73d862) 32%, light-dark(#336a16, #86ea63) 44%,
      light-dark(#756100, #f4ff96) 48%, light-dark(#216b15, #71d846) 52%,
      light-dark(#386900, #9fea7d) 66%, light-dark(#756100, #faffcb) 70%,
      light-dark(#236b27, #73d862) 74%);
    background-size: 360% 100%;
    animation: orch-fireflies 4s ease-in-out infinite;
  }
  & .sf-t-error.sf-fx-shimmer {
    --orch-static: light-dark(#472267, #eedfff);
    color: var(--orch-static);
    background-image: none;
    -webkit-background-clip: border-box;
    background-clip: border-box;
    animation: orch-glitch 2.9s steps(1, end) infinite;
  }
}
@keyframes orch-coals {
  0%, 100% { text-shadow: 0 0 2px #ff351633, 0 0 5px #ff431900; }
  50% { text-shadow: 0 0 3px #ffac2588, 0 0 5px #ff4319a0; }
}
@keyframes orch-fireflies {
  0%, 100% { background-position: 100% 0%; text-shadow: 0 0 0 #98ff5600; }
  44% { background-position: 0% 0%; text-shadow: 0 0 6px #98ff5666; }
  68% { background-position: 30% 0%; text-shadow: 0 0 0 #98ff5600; }
}
@keyframes orch-glitch {
  0%, 36%, 87%, 100% { text-shadow: 0 0 0 #21edff00, 0 0 0 #ff42ae00; }
  26%, 77% { text-shadow: 2px -1px 0 #21edff, -2px 1px 0 #ff42ae; }
  30%, 82% { text-shadow: -1px 1px 0 #21edff, 1px -1px 0 #ff42ae; }
  33% { text-shadow: 2px 0 0 #21edff, -2px 0 0 #ff42ae; }
}
@media (prefers-reduced-motion: reduce) {
  [data-role="omp.composer.line"]:not([data-id^="orch."]) > .sf-editor .sf-fx-shimmer:is(.sf-t-warning, .sf-t-success, .sf-t-error) {
    animation: none;
    background-image: none;
    -webkit-background-clip: border-box;
    background-clip: border-box;
    text-shadow: none;
    color: var(--orch-static);
  }
}`
