#include "4917/metal_range_search.hpp"
#include <chrono>
#include <cstdio>
#include <cstdlib>
int main(int c,char**v){(void)c;uint64_t n=strtoull(v[2],0,10);auto s=i4917::MetalRangeSearch::create({(uint32_t)strtoul(v[1],0,16),20000000000ull,n});s->advance(1<<20);auto t=std::chrono::steady_clock::now();uint64_t d=s->progress().completedCandidates;while(!s->progress().complete)s->advance(~0ull);double e=std::chrono::duration<double>(std::chrono::steady_clock::now()-t).count();auto&p=s->progress();uint64_t h=0;for(auto&b:p.winnersByLength){h=h*31+b.bestScore;for(auto i:b.candidateIds)h=(h^i)*0x9e3779b97f4a7c15ull;}
printf("%s %.0fM/s halted %llu cycled %llu pruned %llu errors %llu winners %016llx\n",v[1],(n-d)/e/1e6,p.outcomes.halted,p.outcomes.cycled,p.outcomes.pruned,p.outcomes.errors,h);}