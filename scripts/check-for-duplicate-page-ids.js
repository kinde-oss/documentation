import fs from "fs";
import path from "path";
import {globSync} from "glob";
import matter from "gray-matter";

// Directory to search for MDX files
const docsDirectory = path.join(process.cwd(), "./src/content/docs");

// Function to get relative path from '/src'
function getRelativePath(filePath) {
  const srcIndex = filePath.indexOf("/src");
  return filePath.substring(srcIndex);
}

// Function to check for duplicate page_ids, and for relatedArticles IDs that
// match no page. The footer drops those links without any warning.
export function checkForDuplicatePageIds() {
  const logs = [];

  // Use glob to find all MDX files
  const files = globSync(`${docsDirectory}/**/*.mdx`);

  const pageIds = new Map();
  const relatedArticles = [];
  let duplicatesFound = false;

  files.forEach((file) => {
    const content = fs.readFileSync(file, "utf8");
    const {data: frontmatter} = matter(content);

    if (frontmatter.page_id) {
      if (pageIds.has(frontmatter.page_id)) {
        logs.push(`Duplicate page_id found: ${frontmatter.page_id}`);
        logs.push(`- ${getRelativePath(file)}`);
        logs.push(`- ${getRelativePath(pageIds.get(frontmatter.page_id))}`);
        duplicatesFound = true;
      } else {
        pageIds.set(frontmatter.page_id, file);
      }
    } else {
      logs.push(`No page_id found in: ${getRelativePath(file)}`);
    }

    for (const id of frontmatter.relatedArticles ?? []) {
      relatedArticles.push({id, file});
    }
  });

  const unknownRelated = relatedArticles.filter(({id}) => !pageIds.has(id));
  unknownRelated.forEach(({id, file}) => {
    logs.push(`relatedArticles ID matches no page: ${id}`);
    logs.push(`- ${getRelativePath(file)}`);
  });

  if (duplicatesFound) {
    logs.push("Page ID check complete with duplicates.");
  } else {
    logs.push("No duplicates found.");
  }

  if (unknownRelated.length > 0) {
    logs.push(`${unknownRelated.length} relatedArticles ID(s) match no page.`);
  } else {
    logs.push("All relatedArticles IDs match a page.");
  }

  console.log(logs.join("\n"));

  if (duplicatesFound || unknownRelated.length > 0) {
    process.exit(1);
  }
}

checkForDuplicatePageIds();
