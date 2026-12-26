// Runs each program once to its first repeat, then replays the known trace through each detector.
#include "machine_internal.hpp"
#include "candidate_range.hpp"
#include <algorithm>
#include <cstdio>
#include <cstdlib>
#include <functional>
#include <random>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>
using namespace i4917_detail; using u=uint64_t;
struct S{u m;uint32_t r;}; // r = r0<<8|r1<<4|pc
struct Tr{std::vector<uint8_t> pc;std::vector<uint8_t> chg;std::vector<uint32_t> hash;u mu=0,la=0;bool halt=false;
 u at(u n)const{return n<mu+la?n:mu+(n-mu)%la;}};
static inline unsigned cell(u m,unsigned i){return m>>(4*i)&15;}
static void run(u id,Tr&t){ t.pc.clear();t.chg.clear();t.hash.clear();u m=0;for(int i=0;i<16;i++)m|=(id>>(60-4*i)&15)<<(4*i);unsigned a=0,b=0,pc=0;
 static thread_local std::vector<std::pair<u,uint32_t>> tab;static thread_local std::vector<uint32_t> idx,ep;static thread_local uint32_t e=0;if(tab.empty()){tab.resize(1<<18);idx.resize(1<<18);ep.resize(1<<18);}e++;
 bool ch=false;for(u n=0;;n++){uint32_t r=a<<8|b<<4|pc;u h=(m^((u)r<<40)^r)*0x9e3779b97f4a7c15ull;u s=h>>46;while(ep[s]==e){if(tab[s].first==m&&tab[s].second==r){t.mu=idx[s];t.la=n-idx[s];t.halt=false;t.chg[t.mu]|=ch?2:0;return;}s=(s+1)&((1<<18)-1);}ep[s]=e;tab[s]={m,r};idx[s]=n;
  t.pc.push_back(pc);t.chg.push_back(ch);t.hash.push_back(h>>20);ch=false;unsigned q=(pc+1)&15,af=(pc+2)&15,o=cell(m,pc),x=cell(m,q);
  switch(o){case 0:t.halt=true;t.mu=n+1;t.la=0;return;case 1:a=(a+b)&15;pc=q;break;case 2:a=(a-b)&15;pc=q;break;case 3:a=(a+1)&15;pc=q;break;case 4:b=(b+1)&15;pc=q;break;case 5:a=(a-1)&15;pc=q;break;case 6:b=(b-1)&15;pc=q;break;case 7:pc=q;break;case 8:pc=af;break;case 9:a=cell(m,x);pc=af;break;case 10:b=cell(m,x);pc=af;break;
  case 11:case 12:{u z=m,v=o==11?a:b;m=(m&~(15ull<<(4*x)))|v<<(4*x);ch=z!=m;pc=af;break;}case 13:pc=x;break;case 14:pc=a==0?x:af;break;case 15:pc=a?x:af;break;} } }
struct C{u steps=0,saves=0,cmp=0;bool miss=false;};
using D=std::function<C(const Tr&)>;
static const u CAP=1<<22;
static inline bool back(const Tr&t,u n){return t.pc[t.at(n)]<=t.pc[t.at(n-1)];}
// walk: f(n,index)->true when it recognises a repeat at step n
template<class F>static C walk(const Tr&t,F f){C c;if(t.halt){c.steps=t.mu;for(u n=1;n<t.mu;n++)f(n,n,c);return c;}for(u n=1;;n++){if(f(n,t.at(n),c)){c.steps=n;return c;}if(n>4*(t.mu+t.la)+4096){c.miss=true;c.steps=n;return c;}}}
static C floyd(const Tr&t){C c;if(t.halt){u r=(t.mu+1)/2;c.steps=t.mu%2?3*(r-1)+2:3*r;c.cmp=r;return c;}u r=std::max<u>(t.mu,1);r=(r+t.la-1)/t.la*t.la;c.steps=3*r;c.cmp=r;return c;}
static D brent(double g,bool only_back){return [=](const Tr&t){u s=0,d=0;double p=1;return walk(t,[&](u n,u i,C&c){if(only_back&&!back(t,n))return false;c.cmp++;if(i==s)return true;if(++d>=(u)p){s=i;c.saves++;p=std::max(p*g,p+1);d=0;}return false;});};}
static D first10(int N){return [=](const Tr&t){std::vector<std::pair<int,u>> v;return walk(t,[&](u n,u i,C&c){if(!back(t,n))return false;for(auto&e:v)if(e.first==t.pc[i]){c.cmp++;return e.second==i;}if((int)v.size()<N){v.push_back({t.pc[i],i});c.saves++;}return false;});};}
static D perAddr(int N,bool onchg){return [=](const Tr&t){struct E{int a;u s,k,p;};std::vector<E> v;bool ch=false;return walk(t,[&](u n,u i,C&c){ch|=t.chg[i]!=0;if(!back(t,n))return false;if(onchg&&ch){v.clear();ch=false;}for(auto&e:v)if(e.a==t.pc[i]){c.cmp++;if(e.s==i)return true;if(++e.k==e.p){e.s=i;e.p*=2;e.k=0;c.saves++;}return false;}if((int)v.size()<N){v.push_back({t.pc[i],i,0,1});c.saves++;}return false;});};}
static D hashed(unsigned N,bool only_back){return [=](const Tr&t){std::vector<u> v(N,~0ull);u s=0,p=1,d=0;return walk(t,[&](u n,u i,C&c){if(only_back&&!back(t,n))return false;c.cmp++;u&e=v[t.hash[i]%N];if(e==i||s==i)return true;e=i;c.saves++;if(++d==p){s=i;p*=2;d=0;}return false;});};}
static D nivasch(bool only_back){return [=](const Tr&t){std::vector<u> st;return walk(t,[&](u n,u i,C&c){if(only_back&&!back(t,n))return false;auto k=[&](u j){return (u)t.hash[j]<<32|j;};while(!st.empty()&&k(st.back())>k(i)){st.pop_back();c.cmp++;}c.cmp++;if(!st.empty()&&st.back()==i)return true;st.push_back(i);c.saves++;return false;});};}
static C ideal(const Tr&t){C c;c.steps=t.mu+t.la;return c;}
static D idealBack(){return [](const Tr&t){std::vector<bool> seen(t.mu+t.la+1);return walk(t,[&](u n,u i,C&c){if(!back(t,n))return false;if(seen[i])return true;seen[i]=true;c.saves++;return false;});};}
int main(int argc,char**argv){int blocks=atoi(argv[1]);std::mt19937_64 g(777);std::vector<u> bs;while((int)bs.size()<blocks){u id=g();uint16_t a=0,o=0;run_search_aggregate_candidate_with_accesses(id>>36<<36,16,a,o);if(a&0xff80)bs.push_back(id>>20<<20);}
 std::vector<std::pair<std::string,D>> ds={{"first repeat (limit)",ideal},{"Floyd",floyd},{"Brent, every step (today)",brent(2,false)},{"Brent, backward jumps only",brent(2,true)},{"Brent x1.5, every step",brent(1.5,false)},{"Brent x1.5, backward only",brent(1.5,true)},{"first 10 landmarks, never refreshed",first10(10)},{"10 landmarks, Brent refresh each",perAddr(10,false)},{"10 landmarks, reset on change",perAddr(10,true)},{"table of 4, backward + Brent",hashed(4,true)},{"table of 10, backward + Brent",hashed(10,true)},{"table of 16, backward + Brent",hashed(16,true)},{"table of 64, backward + Brent",hashed(64,true)},{"stack of minima, backward",nivasch(true)},{"every backward state (limit)",idealBack()}};
 size_t K=ds.size();struct A{u steps=0,saves=0,cmp=0,miss=0,missS=0,mx=0;};std::vector<std::vector<A>> T(4,std::vector<A>(K));u N[4]{},hl[4]{},gr[4]{};
 std::vector<std::thread> th;for(int w=0;w<4;w++)th.emplace_back([&,w]{Tr t;for(int b=w;b<blocks;b+=4){std::mt19937_64 h(b);for(int q=0;q<96;q++){u base=(h()&0xfff)|((h()&7)<<17);/* 32 lanes = 32 neighbours in bits 12..16 */std::vector<u> mx(K,0);for(u l=0;l<32;l++){u id=bs[b]+(base&0xfff)+((l+((base>>17)<<5))<<12);if(has_no_output_or_store(id))continue;run(id,t);N[w]++;hl[w]+=t.halt;for(size_t k=0;k<K;k++){C c=ds[k].second(t);A&a=T[w][k];a.steps+=c.steps;a.saves+=c.saves;a.cmp+=c.cmp;a.miss+=c.miss;mx[k]=std::max(mx[k],c.steps);}}for(size_t k=0;k<K;k++)T[w][k].mx+=mx[k];gr[w]++;}}});for(auto&x:th)x.join();
 u n=0,hh=0,G=0;for(int w=0;w<4;w++){n+=N[w];hh+=hl[w];G+=gr[w];for(size_t k=0;k<K;k++)if(w){A&a=T[0][k],&b=T[w][k];a.steps+=b.steps;a.saves+=b.saves;a.cmp+=b.cmp;a.miss+=b.miss;a.mx+=b.mx;}}
 printf("%llu programs, %.1f%% halt\n%-38s %8s %8s %8s %8s %12s\n",n,100.*hh/n,"detector","steps","compares","saves","missed%","worst of 32");
 for(size_t k=0;k<K;k++){A&a=T[0][k];printf("%-38s %8.1f %8.2f %8.2f %8.3f %12.1f\n",ds[k].first.c_str(),(double)a.steps/n,(double)a.cmp/n,(double)a.saves/n,100.*a.miss/(n-hh),(double)a.mx/G);}}
