/*
 * GemBot: Multi-Attempt Search/Fetch Retry and Knowledge Fallback Tests
 */

import { AIHandler, isUnhelpfulSiteRefusal } from '../src/features/ai-handler';
import { Part } from '@google/generative-ai';

function createMockApp() {
    return {
        command: () => {},
        action: () => {},
        event: () => {},
        message: () => {},
        shortcut: () => {},
        view: () => {},
        client: {
            chat: {
                postMessage: async () => ({ ok: true }),
            },
            files: {
                uploadV2: async () => ({ ok: true }),
            },
        },
    } as any;
}

async function runTests() {
    console.log("=== Running Multi-Attempt Search/Fetch and Fallback Tests ===");

    // Test 1: Refusal Pattern Detection
    console.log("\n[Test 1] Testing isUnhelpfulSiteRefusal helper...");

    const refusalSamples = [
        "The website fetched does not contain information about this topic.",
        "The site provided does not mention the founder's date of birth.",
        "The page does not contain any details on pricing.",
        "I cannot answer your question because the site does not have the details.",
        "Based on the fetched website, there is no mention of the release date.",
        "Based on the provided text, I cannot find the answer to your question.",
        "Based on the fetched page, it does not provide the information requested.",
        "There is not enough information in the fetched website to determine the answer.",
        "The fetched article does not include the required specifications."
    ];

    for (const sample of refusalSamples) {
        if (!isUnhelpfulSiteRefusal(sample)) {
            console.error(`FAILED: Expected refusal to be detected for: "${sample}"`);
            process.exit(1);
        }
    }
    console.log(`PASSED: Detected ${refusalSamples.length} refusal patterns.`);

    const nonRefusalSamples = [
        "Based on the fetched website, the company was established in 1998.",
        "The website contains detailed documentation about the REST API.",
        "According to the provided article, the GDP grew by 2.3% last quarter.",
        "Here is the summary of the site content: All servers are operational."
    ];

    for (const sample of nonRefusalSamples) {
        if (isUnhelpfulSiteRefusal(sample)) {
            console.error(`FAILED: Non-refusal falsely detected as refusal: "${sample}"`);
            process.exit(1);
        }
    }
    console.log(`PASSED: ${nonRefusalSamples.length} non-refusal samples correctly passed.`);

    // Test 2: Multi-Fetch Tool Loop Behavior
    console.log("\n[Test 2] Testing multi-fetch tool loop behavior...");
    {
        const mockApp = createMockApp();
        const handler = new AIHandler(mockApp);

        const fetchedUrls: string[] = [];
        (handler as any).executeTool = async (name: string, args: any) => {
            if (name === 'fetch_url_content') {
                fetchedUrls.push(args.url);
                if (args.url === 'https://example.com/site1') {
                    return {
                        functionResponse: {
                            name,
                            response: { content: 'Cookie wall / paywall: Please log in to read this article.' }
                        }
                    };
                }
                if (args.url === 'https://example.com/site2') {
                    return {
                        functionResponse: {
                            name,
                            response: { content: 'The capital of Eldoria is Sunfall.' }
                        }
                    };
                }
            }
            return { functionResponse: { name, response: { content: 'ok' } } };
        };

        let chatCalls = 0;
        const mockProvider = {
            chat: async (prompt: any, options: any) => {
                chatCalls++;
                if (chatCalls === 1) {
                    // Turn 1: Try fetching site 1
                    return {
                        text: "Let me check the first source.",
                        toolCalls: [{ name: 'fetch_url_content', arguments: { url: 'https://example.com/site1' } }],
                        usage: { totalTokens: 50 }
                    };
                } else if (chatCalls === 2) {
                    // Turn 2: First site failed, try site 2
                    return {
                        text: "The first site was paywalled. Let me try the second link.",
                        toolCalls: [{ name: 'fetch_url_content', arguments: { url: 'https://example.com/site2' } }],
                        usage: { totalTokens: 60 }
                    };
                } else {
                    // Turn 3: Final answer based on site 2
                    return {
                        text: "The capital of Eldoria is Sunfall.",
                        toolCalls: [],
                        usage: { totalTokens: 40 }
                    };
                }
            }
        };
        (handler as any).provider = mockProvider;

        const response = await handler.processAIQuestion("What is the capital of Eldoria?", [], "C123");
        if (!response.text.includes("Sunfall")) {
            console.error(`FAILED: Expected response to include 'Sunfall', got: "${response.text}"`);
            process.exit(1);
        }
        if (fetchedUrls.length !== 2 || fetchedUrls[0] !== 'https://example.com/site1' || fetchedUrls[1] !== 'https://example.com/site2') {
            console.error(`FAILED: Expected both URLs to be fetched in order, got:`, fetchedUrls);
            process.exit(1);
        }
        console.log("PASSED: Multi-fetch loop correctly fetched alternative URL and formulated final answer.");
    }

    // Test 3: Duplicate URL Fetch Prevention
    console.log("\n[Test 3] Testing duplicate URL fetch prevention...");
    {
        const mockApp = createMockApp();
        const handler = new AIHandler(mockApp);

        let secondToolCallResponse: any = null;
        let executeCallCount = 0;

        (handler as any).executeTool = async (name: string, args: any) => {
            executeCallCount++;
            return {
                functionResponse: {
                    name,
                    response: { content: 'Initial page text' }
                }
            };
        };

        let chatStep = 0;
        const mockProvider = {
            chat: async (prompt: any, options: any) => {
                chatStep++;
                if (chatStep === 1) {
                    return {
                        text: "",
                        toolCalls: [{ name: 'fetch_url_content', arguments: { url: 'https://example.com/repeat' } }]
                    };
                } else if (chatStep === 2) {
                    // Inspect history to see tool response
                    const history = options.history || [];
                    // Last entry is the function response
                    secondToolCallResponse = history[history.length - 1];

                    // Model attempts to fetch identical URL again
                    return {
                        text: "",
                        toolCalls: [{ name: 'fetch_url_content', arguments: { url: 'https://example.com/repeat' } }]
                    };
                } else {
                    const history = options.history || [];
                    secondToolCallResponse = history[history.length - 1];
                    return {
                        text: "Done",
                        toolCalls: []
                    };
                }
            }
        };
        (handler as any).provider = mockProvider;

        await handler.processAIQuestion("Check repeat URL", [], "C123");

        // executeTool should only be called once because the second was rejected as duplicate before calling executeTool
        if (executeCallCount !== 1) {
            console.error(`FAILED: executeTool should have been called exactly 1 time, called: ${executeCallCount}`);
            process.exit(1);
        }

        const duplicateResp = secondToolCallResponse?.parts?.[0]?.functionResponse?.response?.error;
        if (!duplicateResp || !duplicateResp.includes('already been fetched')) {
            console.error(`FAILED: Expected duplicate fetch error message, got:`, duplicateResp);
            process.exit(1);
        }
        console.log("PASSED: Duplicate fetch URL correctly rejected with informative message.");
    }

    // Test 4: Max Fetch Attempts Limit & Tool Filtering
    console.log("\n[Test 4] Testing max fetch attempts limit and tool filtering...");
    {
        const mockApp = createMockApp();
        const handler = new AIHandler(mockApp);

        (handler as any).executeTool = async (name: string, args: any) => {
            return {
                functionResponse: {
                    name,
                    response: { content: `Content from ${args.url}` }
                }
            };
        };

        let chatIteration = 0;
        let toolsAtIteration4: any[] = [];

        const mockProvider = {
            chat: async (prompt: any, options: any) => {
                chatIteration++;
                if (chatIteration <= 3) {
                    return {
                        text: `Fetching url ${chatIteration}`,
                        toolCalls: [{ name: 'fetch_url_content', arguments: { url: `https://example.com/url${chatIteration}` } }]
                    };
                } else {
                    // Iteration 4: fetchAttempts is now 3 (>= maxFetchAttempts)
                    toolsAtIteration4 = options.tools || [];
                    return {
                        text: "Synthesized final answer without more fetches.",
                        toolCalls: []
                    };
                }
            }
        };
        (handler as any).provider = mockProvider;

        await handler.processAIQuestion("Question requiring multiple fetches", [], "C123");

        const hasFetchInIteration4 = toolsAtIteration4.some(t => t.name === 'fetch_url_content');
        if (hasFetchInIteration4) {
            console.error("FAILED: fetch_url_content should have been filtered out after reaching maxFetchAttempts.");
            process.exit(1);
        }
        console.log("PASSED: fetch_url_content was dynamically disabled after max fetch attempts.");
    }

    // Test 5: Refusal Detection and Knowledge Fallback
    console.log("\n[Test 5] Testing knowledge fallback when site refusal is detected...");
    {
        const mockApp = createMockApp();
        const handler = new AIHandler(mockApp);

        (handler as any).executeTool = async (name: string, args: any) => {
            return {
                functionResponse: {
                    name,
                    response: { content: 'Irrelevant advertisement content' }
                }
            };
        };

        let chatStep = 0;
        let fallbackPromptReceived = "";

        const mockProvider = {
            chat: async (prompt: any, options: any) => {
                chatStep++;
                if (chatStep === 1) {
                    return {
                        text: "",
                        toolCalls: [{ name: 'fetch_url_content', arguments: { url: 'https://example.com/unhelpful' } }]
                    };
                } else if (chatStep === 2) {
                    // Model gives unhelpful refusal
                    return {
                        text: "The website fetched does not contain information about the inventor of JavaScript.",
                        toolCalls: []
                    };
                } else {
                    // Knowledge fallback call!
                    fallbackPromptReceived = prompt;
                    return {
                        text: "JavaScript was created by Brendan Eich in 1995 while working at Netscape.",
                        toolCalls: []
                    };
                }
            }
        };
        (handler as any).provider = mockProvider;

        const result = await handler.processAIQuestion("Who invented JavaScript?", [], "C123");

        if (!fallbackPromptReceived.includes("The user asked: \"Who invented JavaScript?\"")) {
            console.error(`FAILED: Fallback prompt did not include original question. Got: "${fallbackPromptReceived}"`);
            process.exit(1);
        }
        if (!result.text.includes("Brendan Eich")) {
            console.error(`FAILED: Expected knowledge fallback answer with Brendan Eich, got: "${result.text}"`);
            process.exit(1);
        }
        if (result.text.includes("does not contain information")) {
            console.error(`FAILED: Output should not contain the original refusal string.`);
            process.exit(1);
        }
        console.log("PASSED: Unhelpful refusal triggered fallback to internal knowledge.");
    }

    console.log("\nALL TESTS PASSED SUCCESSFULLY!");
    process.exit(0);
}

runTests().catch(err => {
    console.error("Test execution failed with error:", err);
    process.exit(1);
});
