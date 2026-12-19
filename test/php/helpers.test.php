<?php
// Pure logic of the WordPress helpers, run without WordPress: both scripts stop before their
// dispatch when SEO_MCP_TEST is defined. Run through test/unit/php.test.mjs (part of npm test).
define('SEO_MCP_TEST', true);
$args = [];
require __DIR__ . '/../../scripts/mfn-builder.php';
require __DIR__ . '/../../scripts/wp-helper.php';

$checks = 0; $failures = [];
function check(string $name, bool $ok): void { global $checks, $failures; $checks++; if (!$ok) $failures[] = $name; }
function throws(callable $fn): bool { try { $fn(); return false; } catch (RuntimeException $e) { return true; } }

// --- Yoast social profiles: which URLs belong to a named platform ---------------------------
check('instagram', h_social_platform('https://www.instagram.com/octocat/') === 'instagram');
check('youtube channel', h_social_platform('https://www.youtube.com/@octocat') === 'youtube');
check('youtu.be short link', h_social_platform('https://youtu.be/abc123') === 'youtube');
check('pinterest country domain', h_social_platform('https://www.pinterest.es/octocat/') === 'pinterest');
check('wikipedia', h_social_platform('https://en.wikipedia.org/wiki/Example') === 'wikipedia');
check('tiktok has no named field', h_social_platform('https://www.tiktok.com/@octocat') === null);
check('not a url', h_social_platform('not a url') === null);
[$named, $rest] = h_split_social([
  'https://www.instagram.com/octocat/', 'https://www.tiktok.com/@octocat',
  'https://www.youtube.com/@octocat', 'https://www.instagram.com/second/',
]);
check('split: first URL per platform is named', $named === ['instagram' => 'https://www.instagram.com/octocat/', 'youtube' => 'https://www.youtube.com/@octocat']);
check('split: a second URL of the same platform stays in the rest', $rest === ['https://www.tiktok.com/@octocat', 'https://www.instagram.com/second/']);

// --- Muffin Builder: nested entries are listed and edited by path ----------------------------
$toggle = ['type' => 'toggle', 'uid' => 'abc123def', 'attr' => ['tag' => 'h5', 'tabs' => [
  ['title' => 'Email', 'content' => 'info@example.com', 'icon' => 'icon-email', 'image' => ''],
  ['title' => 'Hours', 'content' => '9 - 18', 'icon' => 'icon-clock', 'image' => ''],
]]];
$sections = [['wraps' => [['items' => [$toggle]]]]];
$fields = (array) mfn_summarize($sections)[0]['fields'];
check('summarize lists nested entries by path', ($fields['tabs.1.content'] ?? null) === '9 - 18' && ($fields['tabs.0.title'] ?? null) === 'Email');

$created = [];
$item = $toggle;
check('replace a nested string returns the old value', mfn_set_field($item, 'tabs.1.content', '10 - 19', $created) === '9 - 18' && $item['attr']['tabs'][1]['content'] === '10 - 19');
check('top-level field still works', mfn_set_field($item, 'tag', 'h4', $created) === 'h5' && $item['attr']['tag'] === 'h4');

$old = mfn_set_field($item, 'tabs.2.title', 'Phone', $created);
check('append at the next index creates the entry', count($item['attr']['tabs']) === 3 && $created === ['tabs.2'] && $old === '');
check('appended entry has the previous entry\'s keys', array_keys($item['attr']['tabs'][2]) === array_keys($item['attr']['tabs'][1]));
check('appended entry starts empty except the edited field', $item['attr']['tabs'][2] === ['title' => 'Phone', 'content' => '', 'icon' => '', 'image' => '']);
mfn_set_field($item, 'tabs.2.content', '+00 000 000 000', $created);
check('a second edit fills the new entry without appending again', count($item['attr']['tabs']) === 3 && $created === ['tabs.2'] && $item['attr']['tabs'][2]['content'] === '+00 000 000 000');

$before = $item;
check('skipping an index is refused', throws(function () use (&$item, &$created) { mfn_set_field($item, 'tabs.9.title', 'X', $created); }));
check('a refused skip leaves the list as it was', $item['attr']['tabs'] === $before['attr']['tabs']);
check('an unknown nested key is refused', throws(function () use (&$item, &$created) { mfn_set_field($item, 'tabs.0.nosuch', 'X', $created); }));
check('descending into a string is refused', throws(function () use (&$item, &$created) { mfn_set_field($item, 'tag.0.x', 'X', $created); }));
check('appending to an empty list is refused (no shape to copy)', throws(function () use (&$created) { $empty = ['attr' => ['tabs' => []]]; mfn_set_field($empty, 'tabs.0.title', 'X', $created); }));

$legacy = ['uid' => 'old', 'fields' => ['title' => 'A']];
check('items without attr use the fields bag', mfn_set_field($legacy, 'title', 'B', $created) === 'A' && $legacy['fields']['title'] === 'B');

check('builder data survives an encode/decode round trip', unserialize(base64_decode(mfn_encode($sections)), ['allowed_classes' => false]) === $sections);

// --- seo_update: what it will and will not write ----------------------------------------------
check('yoast key', h_is_yoast_key('_yoast_wpseo_title') && h_is_yoast_key('_yoast_wpseo_meta-robots-noindex') && h_is_yoast_key('_yoast_wpseo_opengraph-title'));
check('other meta is not a yoast key', !h_is_yoast_key('_thumbnail_id') && !h_is_yoast_key('_wp_page_template') && !h_is_yoast_key('mfn-page-items'));
check('a key that only starts like one is refused', !h_is_yoast_key('_yoast_wpseo_') && !h_is_yoast_key("_yoast_wpseo_title\n") && !h_is_yoast_key('_yoast_wpseo_Title') && !h_is_yoast_key(7));
check('the featured image id may be read back, not written', h_is_readable_key('_thumbnail_id') && h_is_readable_key('_yoast_wpseo_title') && !h_is_readable_key('_edit_lock'));
check('rebuild states', h_rebuild_ok('rebuilt') && h_rebuild_ok('created') && !h_rebuild_ok('error: no builder') && !h_rebuild_ok(''));
$ok = ['_yoast_wpseo_title' => 'T', '_yoast_wpseo_metadesc' => ''];
check('a normal update may run', h_seo_update_refusal(12, true, $ok, 0, []) === null);
check('missing post', h_seo_update_refusal(12, false, $ok, 0, []) === 'post 12 not found' && h_seo_update_refusal(0, true, $ok, 0, []) === 'post 0 not found');
check('empty update', h_seo_update_refusal(12, true, [], 0, []) === 'nothing to update');
check('a foreign key refuses the whole update', h_seo_update_refusal(12, true, $ok + ['_wp_page_template' => 'x'], 0, []) === 'refusing to write meta key _wp_page_template');
check('a non-string value is refused', h_seo_update_refusal(12, true, ['_yoast_wpseo_title' => ['a']], 0, []) === 'value of _yoast_wpseo_title must be a string');
check('primary category the post is in', h_seo_update_refusal(12, true, $ok, 7, [3, 7]) === null);
check('primary category the post is not in', h_seo_update_refusal(12, true, $ok, 9, [3, 7]) === 'Post 12 is not in category 9 (it is in 3, 7); assign the category first, Yoast ignores a primary category the post does not have.');
check('primary category on a post with none', strpos((string) h_seo_update_refusal(12, true, $ok, 9, []), '(it is in none)') !== false);

if ($failures) { fwrite(STDERR, "FAILED:\n  " . implode("\n  ", $failures) . "\n"); exit(1); }
echo "ok {$checks} checks\n";
