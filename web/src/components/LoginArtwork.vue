<template>
  <svg aria-hidden="true" viewBox="0 0 420 292" fill="none" class="login-art">
    <defs>
      <linearGradient id="sky" x2=".3" y2="1">
        <stop stop-color="#fff"/><stop offset="1" stop-color="#b1d6ff"/>
      </linearGradient>
      <linearGradient id="fold" x2=".9" y2="1">
        <stop stop-color="#93e5ff"/><stop offset=".46" stop-color="#50abff"/><stop offset="1" stop-color="#2461ec"/>
      </linearGradient>
      <linearGradient id="photo" x2="0" y2="1">
        <stop stop-color="#72b5ff"/><stop offset="1" stop-color="#e7fbff"/>
      </linearGradient>
      <filter id="lift" x="-50%" y="-50%" width="200%" height="220%">
        <feDropShadow dx="0" dy="10" stdDeviation="9" flood-color="#021850" flood-opacity=".34"/>
      </filter>
    </defs>
    <g stroke="#a8dfff" stroke-opacity=".24">
      <ellipse cx="210" cy="155" rx="194" ry="79" transform="rotate(-18 210 155)"/>
      <ellipse cx="210" cy="155" rx="184" ry="98" stroke-dasharray="3 7" transform="rotate(19 210 155)"/>
      <circle cx="210" cy="146" r="128" stroke-opacity=".12"/>
    </g>
    <g fill="#abedff">
      <circle cx="34" cy="221" r="3"/><circle cx="369" cy="93" r="3"/><circle cx="121" cy="43" r="2"/>
      <path d="m322 27 2 8 8 2-8 2-2 8-2-8-8-2 8-2ZM72 135l2 6 6 2-6 2-2 6-2-6-6-2 6-2Z"/>
    </g>
    <g filter="url(#lift)">
      <path d="M144 144a36 36 0 0 1 4-72 59 59 0 0 1 112-7 40 40 0 1 1 8 79Z" fill="url(#sky)" stroke="#fff" stroke-width="2"/>
      <path d="M206 95V57m-15 15 15-15 15 15" stroke="#508ef1" stroke-width="9" stroke-linecap="round" stroke-linejoin="round"/>
      <g transform="rotate(-6 206 194)">
        <path d="M109 137q0-15 15-15h55q8 0 15 9l9 10h80q16 0 16 16v84q0 15-15 15H124q-15 0-15-15Z" fill="#3377ed" stroke="#8ed5ff" stroke-width="2"/>
        <g transform="rotate(-10 172 176)">
          <rect x="133" y="109" width="100" height="116" rx="9" fill="#fff"/>
          <path d="M148 126h44m-44 12h64m-64 12h52" stroke="#b0cdfb" stroke-width="5" stroke-linecap="round"/>
        </g>
        <g transform="rotate(15 238 160)">
          <rect x="191" y="111" width="96" height="91" rx="9" fill="white"/>
          <rect x="198" y="118" width="82" height="72" rx="5" fill="url(#photo)"/>
          <circle cx="218" cy="135" r="9" fill="#ffdf8b"/>
          <path d="m198 173 26-25 16 17 15-11 25 19v17h-82Z" fill="#4ec5be"/>
          <path d="m205 190 54-48 21 18v30Z" fill="#317ed1"/>
        </g>
        <path d="M105 176q-2-15 13-15h176q15 0 12 15l-9 66q-2 15-17 15H131q-15 0-17-15Z" fill="url(#fold)" stroke="#a3deff" stroke-width="2"/>
        <path d="M191 222a11 11 0 0 1-1-22 16 16 0 0 1 31-1 12 12 0 1 1 1 23Z" fill="white" opacity=".95"/>
      </g>
      <g transform="translate(38 64) rotate(-14)">
        <rect width="49" height="53" rx="12" fill="url(#sky)"/>
        <path d="M12 15h25M12 25h25M12 35h15" stroke="#4786ee" stroke-width="4" stroke-linecap="round"/>
      </g>
      <g transform="translate(344 154) rotate(13)">
        <rect width="54" height="54" rx="15" fill="#b8f6e5"/>
        <path d="M15 27l8 8 16-17" stroke="#009c99" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>
      </g>
    </g>
  </svg>
</template>
