const svgNamespace = 'http://www.w3.org/2000/svg';

/**
 * Decorative "import from Plex" icon: a simple Plex-style chevron in Plex orange
 * (third-party marks keep their real colour) beside a line-style download arrow that
 * matches the lucide set (24px grid, 1.8 stroke, currentColor). Built locally; no
 * external image is fetched. The containing button provides the accessible name.
 */
export function plexImportIcon(): SVGSVGElement {
  const svg = document.createElementNS(svgNamespace, 'svg');
  for (const [name, value] of Object.entries({ viewBox: '0 0 24 24', width: '22', height: '22', 'aria-hidden': 'true',
    focusable: 'false', class: 'plex-import-icon' })) svg.setAttribute(name, value);
  const chevron = document.createElementNS(svgNamespace, 'path');
  chevron.setAttribute('d', 'M2 3h5.5l6 9-6 9H2l6-9z');
  chevron.setAttribute('fill', '#E5A00D');
  const arrow = document.createElementNS(svgNamespace, 'path');
  arrow.setAttribute('d', 'M19 4v10m-3.5-3.5L19 14l3.5-3.5M15.5 20h7');
  for (const [name, value] of Object.entries({ fill: 'none', stroke: 'currentColor', 'stroke-width': '1.8',
    'stroke-linecap': 'round', 'stroke-linejoin': 'round' })) arrow.setAttribute(name, value);
  svg.append(chevron, arrow);
  return svg;
}
