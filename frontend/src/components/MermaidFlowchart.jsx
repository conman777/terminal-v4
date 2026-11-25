import { useId } from 'react';

const NODE = '([A-Za-z_][A-Za-z0-9_-]*)(?:\\[([^\\]\\r\\n]{1,80})\\]|\\(([^()\\r\\n]{1,80})\\)|\\{([^{}\\r\\n]{1,80})\\})?';
const EDGE = new RegExp(`^${NODE}\\s*-->\\s*(?:\\|([^|\\r\\n]{1,60})\\|\\s*)?${NODE}$`);
const DECLARATION = new RegExp(`^${NODE}$`);

function parseFlowchart(source) {
  if (source.length > 8192) return null;
  const lines = source.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const header = /^(?:graph|flowchart)\s+(TD|TB|LR)$/i.exec(lines.shift() || '');
  if (!header) return null;
  const nodes = new Map(), edges = [];
  const addNode = (id, label, shape) => {
    const previous = nodes.get(id);
    const clean = label?.replace(/^"(.*)"$/, '$1');
    if (previous) { if (clean) { previous.label = clean; previous.shape = shape; } return; }
    nodes.set(id, { id, label: clean || id, shape, incoming: 0, outgoing: [], layer: 0 });
  };
  for (const line of lines) {
    const edge = EDGE.exec(line);
    if (edge) {
      addNode(edge[1], edge[2] || edge[3] || edge[4], edge[4] ? 'decision' : 'box');
      addNode(edge[6], edge[7] || edge[8] || edge[9], edge[9] ? 'decision' : 'box');
      edges.push([edge[1], edge[6], edge[5] || '']);
    } else {
      const declaration = DECLARATION.exec(line);
      if (!declaration) return null;
      addNode(declaration[1], declaration[2] || declaration[3] || declaration[4], declaration[4] ? 'decision' : 'box');
    }
    if (nodes.size > 32 || edges.length > 64) return null;
  }
  if (!edges.length) return null;
  for (const [from, to] of edges) { nodes.get(from).outgoing.push(to); nodes.get(to).incoming += 1; }
  const ready = [...nodes.values()].filter(node => node.incoming === 0);
  const ordered = [];
  for (let index = 0; index < ready.length; index += 1) {
    const node = ready[index]; ordered.push(node);
    for (const id of node.outgoing) {
      const child = nodes.get(id);
      child.layer = Math.max(child.layer, node.layer + 1);
      child.incoming -= 1;
      if (child.incoming === 0) ready.push(child);
    }
  }
  if (ordered.length !== nodes.size) return null;
  const groups = [];
  for (const node of nodes.values()) (groups[node.layer] ||= []).push(node);
  const across = Math.max(...groups.map(group => group.length));
  const horizontal = header[1].toUpperCase() === 'LR';
  const nodeHalfWidth = node => Math.round(Math.min(108, Math.max(64, (Array.from(node.label).length * 7.2 + 28) / 2)));
  const layerWidths = groups.map(group => Math.max(...group.map(node => nodeHalfWidth(node) * 2)));
  const layerOffsets = [];
  let cursor = 24;
  for (const width of layerWidths) {
    layerOffsets.push(cursor + width / 2);
    cursor += width + 48;
  }
  const rowStep = horizontal ? 76 : 92;
  const colStep = 176;
  for (const [layer, group] of groups.entries()) {
    for (const [position, node] of group.entries()) {
      node.halfW = nodeHalfWidth(node);
      const acrossPosition = horizontal
        ? (across - group.length) * (rowStep / 2) + position * rowStep + 42
        : (across - group.length) * (colStep / 2) + position * colStep + 96;
      node.x = horizontal ? layerOffsets[layer] : acrossPosition;
      node.y = horizontal ? acrossPosition : layer * rowStep + 38;
    }
  }
  return {
    nodes,
    edges,
    horizontal,
    width: horizontal ? Math.max(240, cursor - 24) : Math.max(240, across * colStep + 16),
    height: horizontal ? Math.max(84, across * rowStep + 8) : Math.max(96, groups.length * rowStep + 8),
  };
}

export function MermaidFlowchart({ source }) {
  const markerId = `flow-arrow-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`;
  const graph = parseFlowchart(source);
  if (!graph) return null;
  return <div className="md-flowchart-scroll" role="region" aria-label="Mermaid flowchart" tabIndex={0} data-conversation-scroll-region>
    <svg role="img" aria-label={`Flowchart: ${graph.edges.map(([from, to, label]) => `${graph.nodes.get(from).label} to ${graph.nodes.get(to).label}${label ? ` (${label})` : ''}`).join('; ')}`} width={graph.width} height={graph.height} viewBox={`0 0 ${graph.width} ${graph.height}`}>
      <defs><marker id={markerId} viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 9 5 L 0 9 z" fill="currentColor" /></marker></defs>
      {graph.edges.map(([from, to, edgeLabel], index) => {
        const start = graph.nodes.get(from), end = graph.nodes.get(to);
        const x1 = start.x + (graph.horizontal ? start.halfW + 2 : 0), y1 = start.y + (graph.horizontal ? 0 : 21);
        const x2 = end.x - (graph.horizontal ? end.halfW + 4 : 0), y2 = end.y - (graph.horizontal ? 0 : 23);
        const label = Array.from(edgeLabel);
        return <g key={index} className="md-flowchart-edge"><line x1={x1} y1={y1} x2={x2} y2={y2} stroke="currentColor" strokeWidth="1.5" markerEnd={`url(#${markerId})`} />
          {edgeLabel && <text className="md-flowchart-edge-label" x={(x1 + x2) / 2} y={(y1 + y2) / 2 - 6} textAnchor="middle"><title>{edgeLabel}</title>{label.length > 24 ? `${label.slice(0, 23).join('')}…` : edgeLabel}</text>}</g>;
      })}
      {[...graph.nodes.values()].map(node => {
        const label = Array.from(node.label);
        const hw = node.halfW || 64;
        return <g key={node.id} className="md-flowchart-node">{node.shape === 'decision'
          ? <polygon points={`${node.x},${node.y - 22} ${node.x + hw},${node.y} ${node.x},${node.y + 22} ${node.x - hw},${node.y}`} />
          : <rect x={node.x - hw} y={node.y - 20} width={hw * 2} height="40" rx="10" />}<text x={node.x} y={node.y} textAnchor="middle" dominantBaseline="middle"><title>{node.label}</title>{label.length > 28 ? `${label.slice(0, 27).join('')}…` : node.label}</text></g>;
      })}
    </svg>
  </div>;
}

export { parseFlowchart };
