/* ==== src/formats/svg-clean.js — SVG cleaning ==== */

export function cleanSvgText(text) {
  try {
    const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
    const comments = [];
    const walker = doc.createTreeWalker(doc, 128 /* COMMENT_NODE */, null);
    while (walker.nextNode()) comments.push(walker.currentNode);
    comments.forEach(node => node.parentNode && node.parentNode.removeChild(node));

    const removals = [];
    const removeNode = node => {
      removals.push(node);
      if (node.parentNode) node.parentNode.removeChild(node);
    };
    Array.from(doc.getElementsByTagName('*')).forEach(node => {
      const local = node.localName;
      if (local === 'metadata' || local === 'script' || local === 'title' || local === 'desc' || local === 'namedview') {
        removeNode(node);
      }
    });
    Array.from(doc.getElementsByTagName('*')).forEach(node => {
      const attributes = Array.from(node.attributes || []);
      for (const attr of attributes) {
        if (/^(inkscape|sodipodi|illustrator|adobe):/i.test(attr.name)) {
          node.removeAttribute(attr.name);
          removals.push(attr);
        }
      }
    });
    const out = new XMLSerializer().serializeToString(doc);
    if (!removals.length || out === text) return { text, actions: [], method: 'XML surgery' };
    return {
      text: out,
      actions: [`Removed ${removals.length} metadata, title/description, script, or editor-specific node(s) and attribute(s)`],
      method: 'XML surgery'
    };
  } catch (error) {
    return { text, actions: ['Could not safely rewrite SVG; original returned.'], method: 'container check' };
  }
}
